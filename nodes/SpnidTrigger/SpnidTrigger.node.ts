import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes } from 'n8n-workflow';

import {
	isSuccess,
	pathSegment,
	spnidApiError,
	spnidApiRawRequest,
} from '../Spnid/shared/transport';
import type { SpnidResponse } from '../Spnid/shared/transport';
import { verifyWebhookSignature } from './signature';

/** Shown when Spnid refuses the n8n webhook URL (422). */
export const WEBHOOK_URL_REFUSED_MESSAGE = 'Spnid refused this webhook address.';

/** Shown when the creation answer has no endpoint ID or signing secret. */
export const WEBHOOK_CREATION_INCOMPLETE_MESSAGE =
	'Spnid did not return the webhook endpoint ID and signing secret.';

/** The order events a Spnid webhook endpoint can send. */
const ORDER_EVENT_OPTIONS = [
	{ name: 'Order Cancelled', value: 'order.cancelled' },
	{ name: 'Order Delivered', value: 'order.delivered' },
	{ name: 'Order Disputed', value: 'order.disputed' },
	{ name: 'Order Paid', value: 'order.paid' },
	{ name: 'Order Refunded', value: 'order.refunded' },
	{ name: 'Order Shipped', value: 'order.shipped' },
];

/**
 * The events as a sorted list without repeats. An empty list means every
 * event, as Spnid stores it (and returns the full list).
 */
export function normalizeEvents(events: unknown): string[] {
	const list = Array.isArray(events)
		? events.filter((event): event is string => typeof event === 'string')
		: [];
	const chosen = list.length > 0 ? list : ORDER_EVENT_OPTIONS.map((option) => option.value);
	return [...new Set(chosen)].sort();
}

/** Whether the endpoint on Spnid sends the chosen events to this n8n URL. */
export function endpointMatches(
	endpoint: IDataObject,
	webhookUrl: string | undefined,
	events: unknown,
): boolean {
	if (typeof endpoint.url !== 'string' || endpoint.url !== webhookUrl) {
		return false;
	}
	const stored = normalizeEvents(endpoint.enabled_events);
	const wanted = normalizeEvents(events);
	return stored.length === wanted.length && stored.every((event, index) => event === wanted[index]);
}

function clearStaticData(webhookData: IDataObject): void {
	delete webhookData.webhookId;
	delete webhookData.webhookSecret;
}

/** A 429 (after the retries) or a 5xx: Spnid may answer differently a moment later. */
function isPassingFailure(response: SpnidResponse): boolean {
	return response.statusCode === 429 || (response.statusCode >= 500 && response.statusCode < 600);
}

/** How long a webhook-id is remembered to drop repeated deliveries, in seconds. */
export const SEEN_DELIVERY_SECONDS = 300;

/** The most webhook-ids remembered; the oldest go first. */
export const SEEN_DELIVERY_MAX = 500;

/** The static data key of the remembered webhook-ids (id → seconds). */
const SEEN_DELIVERY_KEY = 'seenWebhookIds';

/** The remembered webhook-ids younger than 300 seconds, at most 500 (the newest). */
function recentDeliveries(webhookData: IDataObject, nowSeconds: number): Record<string, number> {
	const stored = webhookData[SEEN_DELIVERY_KEY];
	const entries: Array<[string, number]> = [];
	if (stored !== null && typeof stored === 'object' && !Array.isArray(stored)) {
		for (const [id, seenAt] of Object.entries(stored as IDataObject)) {
			if (
				typeof seenAt === 'number' &&
				Number.isFinite(seenAt) &&
				nowSeconds - seenAt <= SEEN_DELIVERY_SECONDS
			) {
				entries.push([id, seenAt]);
			}
		}
	}
	entries.sort((a, b) => a[1] - b[1]);
	return Object.fromEntries(entries.slice(-SEEN_DELIVERY_MAX));
}

/** Whether this webhook-id was accepted in the last 300 seconds. Also prunes the list. */
function isRepeatedDelivery(webhookData: IDataObject, id: string, nowSeconds: number): boolean {
	const recent = recentDeliveries(webhookData, nowSeconds);
	webhookData[SEEN_DELIVERY_KEY] = recent;
	return Object.prototype.hasOwnProperty.call(recent, id);
}

/** Remembers an accepted webhook-id. */
function rememberDelivery(webhookData: IDataObject, id: string, nowSeconds: number): void {
	const recent = { ...recentDeliveries(webhookData, nowSeconds), [id]: nowSeconds };
	webhookData[SEEN_DELIVERY_KEY] = recentDeliveries({ [SEEN_DELIVERY_KEY]: recent }, nowSeconds);
}

/** Forgets a webhook-id, so that Spnid's next try of the same delivery is accepted. */
function forgetDelivery(webhookData: IDataObject, id: string, nowSeconds: number): void {
	const recent = recentDeliveries(webhookData, nowSeconds);
	delete recent[id];
	webhookData[SEEN_DELIVERY_KEY] = recent;
}

function headerValue(headers: IDataObject, name: string): string | undefined {
	const value = headers[name];
	if (Array.isArray(value)) {
		return value.length > 0 ? String(value[0]) : undefined;
	}
	return typeof value === 'string' ? value : undefined;
}

export class SpnidTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Spnid Trigger',
		name: 'spnidTrigger',
		icon: { light: 'file:../../icons/spnid.svg', dark: 'file:../../icons/spnid.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["events"].join(", ")}}',
		description: 'Handle Spnid order events via webhooks',
		defaults: {
			name: 'Spnid Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'spnidApi',
				required: true,
			},
		],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				required: true,
				default: [],
				options: ORDER_EVENT_OPTIONS,
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				options: [
					{
						displayName: 'Include Order',
						name: 'includeOrder',
						type: 'boolean',
						default: true,
						description: 'Whether to fetch the full order and add it to the output',
					},
				],
			},
		],
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const webhookData = this.getWorkflowStaticData('node');
				if (typeof webhookData.webhookId !== 'string' || webhookData.webhookId === '') {
					return false;
				}

				const endpointPath = `/v1/webhook_endpoints/${pathSegment(this.getNode(), webhookData.webhookId)}`;

				// A passing failure (429, 5xx, network) must not throw here: n8n would
				// then call delete() and remove the endpoint on Spnid. The stored
				// endpoint is kept as it is.
				let response: SpnidResponse;
				try {
					response = await spnidApiRawRequest.call(this, 'GET', endpointPath);
				} catch (error) {
					this.logger.warn((error as Error).message);
					return true;
				}
				if (isPassingFailure(response)) {
					return true;
				}

				if (response.statusCode === 404) {
					clearStaticData(webhookData);
					return false;
				}
				if (!isSuccess(response)) {
					throw spnidApiError(this.getNode(), response);
				}

				const endpoint = (response.body ?? {}) as IDataObject;
				// Another URL (for example the test URL) or other events: not this
				// webhook. The endpoint and the stored data are left as they are.
				const webhookUrl = this.getNodeWebhookUrl('default');
				const events = this.getNodeParameter('events', []) as string[];
				if (!endpointMatches(endpoint, webhookUrl, events)) {
					return false;
				}

				if (endpoint.status !== 'enabled') {
					let deleted: SpnidResponse;
					try {
						deleted = await spnidApiRawRequest.call(this, 'DELETE', endpointPath);
					} catch (error) {
						this.logger.warn((error as Error).message);
						return true;
					}
					if (isPassingFailure(deleted)) {
						return true;
					}
					if (!isSuccess(deleted) && deleted.statusCode !== 404) {
						throw spnidApiError(this.getNode(), deleted);
					}
					clearStaticData(webhookData);
					return false;
				}

				return true;
			},

			async create(this: IHookFunctions): Promise<boolean> {
				const webhookUrl = this.getNodeWebhookUrl('default');
				const events = this.getNodeParameter('events', []) as string[];

				const response = await spnidApiRawRequest.call(this, 'POST', '/v1/webhook_endpoints', {
					body: {
						url: webhookUrl,
						description: 'n8n',
						enabled_events: events,
					},
				});

				if (response.statusCode === 422) {
					throw spnidApiError(this.getNode(), response, {
						message: WEBHOOK_URL_REFUSED_MESSAGE,
					});
				}
				if (!isSuccess(response)) {
					throw spnidApiError(this.getNode(), response);
				}

				const endpoint = (response.body ?? {}) as IDataObject;
				if (typeof endpoint.id !== 'string' || typeof endpoint.secret !== 'string') {
					throw new NodeApiError(this.getNode(), endpoint as JsonObject, {
						message: WEBHOOK_CREATION_INCOMPLETE_MESSAGE,
					});
				}

				const webhookData = this.getWorkflowStaticData('node');
				webhookData.webhookId = endpoint.id;
				webhookData.webhookSecret = endpoint.secret;
				return true;
			},

			async delete(this: IHookFunctions): Promise<boolean> {
				const webhookData = this.getWorkflowStaticData('node');
				if (typeof webhookData.webhookId === 'string' && webhookData.webhookId !== '') {
					const endpointPath = `/v1/webhook_endpoints/${pathSegment(this.getNode(), webhookData.webhookId)}`;
					const response = await spnidApiRawRequest.call(this, 'DELETE', endpointPath);
					if (!isSuccess(response) && response.statusCode !== 404) {
						throw spnidApiError(this.getNode(), response);
					}
				}
				clearStaticData(webhookData);
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const req = this.getRequestObject();
		const headers = this.getHeaderData() as IDataObject;
		const webhookData = this.getWorkflowStaticData('node');
		const secret =
			typeof webhookData.webhookSecret === 'string' ? webhookData.webhookSecret : undefined;
		const webhookId = headerValue(headers, 'webhook-id');
		const nowSeconds = Math.floor(Date.now() / 1000);

		const valid =
			secret !== undefined &&
			verifyWebhookSignature({
				secret,
				id: webhookId,
				timestamp: headerValue(headers, 'webhook-timestamp'),
				signature: headerValue(headers, 'webhook-signature'),
				body: req.rawBody,
				nowSeconds,
			});

		if (!valid || webhookId === undefined) {
			const res = this.getResponseObject();
			res.status(401).end();
			return { noWebhookResponse: true };
		}

		// The same delivery again (Spnid retries): answered, not run twice.
		if (isRepeatedDelivery(webhookData, webhookId, nowSeconds)) {
			return {};
		}

		// Seen from now on, before the order is read: a repeat of this delivery
		// that comes while the order is being read is not run twice.
		rememberDelivery(webhookData, webhookId, nowSeconds);

		const body = this.getBodyData();
		if (body.type === 'endpoint.ping') {
			return {};
		}

		const data = (body.data ?? {}) as IDataObject;
		const output: IDataObject = {
			id: webhookId,
			type: body.type,
			timestamp: body.timestamp,
			data,
		};

		// Up to 0.1.1 Include Order was a top-level field: a workflow saved
		// then keeps its choice until it is set under Options.
		const options = this.getNodeParameter('options', {}) as IDataObject;
		const includeOrder =
			typeof options.includeOrder === 'boolean'
				? options.includeOrder
				: this.getNodeParameter('includeOrder', true) !== false;
		if (includeOrder && data.object === 'order' && typeof data.id === 'string') {
			const orderPath = `/v1/orders/${pathSegment(this.getNode(), data.id)}`;
			let response: SpnidResponse | undefined;
			try {
				response = await spnidApiRawRequest.call(this, 'GET', orderPath);
			} finally {
				// No answer (a network error, already a NodeApiError without the
				// key): Spnid's next try of this delivery is accepted.
				if (response === undefined) {
					forgetDelivery(webhookData, webhookId, nowSeconds);
				}
			}
			if (!isSuccess(response)) {
				// A 429 or a 5xx: Spnid's next try is accepted. Any other error
				// would come back the same, so the delivery stays seen.
				if (isPassingFailure(response)) {
					forgetDelivery(webhookData, webhookId, nowSeconds);
				}
				throw spnidApiError(this.getNode(), response);
			}
			const order = response.body;
			output.order =
				order !== null && typeof order === 'object' && !Array.isArray(order)
					? (order as IDataObject)
					: {};
		}

		return {
			workflowData: [this.helpers.returnJsonArray([output])],
		};
	}
}
