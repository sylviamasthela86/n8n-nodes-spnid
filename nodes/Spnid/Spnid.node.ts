import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { categoryOperations } from './descriptions/CategoryDescription';
import { listingFields, listingOperations } from './descriptions/ListingDescription';
import { orderFields, orderOperations } from './descriptions/OrderDescription';
import {
	buildInventoryBody,
	buildListingCreateBody,
	buildListingUpdateBody,
	buildShipmentBody,
	compact,
} from './shared/bodies';
import {
	getHeader,
	isSuccess,
	pathSegment,
	spnidApiError,
	spnidApiRawRequest,
	spnidApiRequest,
	spnidApiRequestAllItems,
	type SpnidContext,
} from './shared/transport';

/**
 * Changes the price or the stock of a listing. It reads the listing first to
 * get its ETag and sends it in If-Match, so a sale that happened in the
 * meantime is never overwritten. On 412 (the listing changed after the read)
 * it reads it again and retries once.
 */
export async function updateListingInventory(
	this: SpnidContext,
	listingId: string,
	body: IDataObject,
	itemIndex: number,
): Promise<IDataObject> {
	const listingPath = `/v1/listings/${pathSegment(this.getNode(), listingId, itemIndex)}`;

	const attempt = async () => {
		const current = await spnidApiRawRequest.call(this, 'GET', listingPath, { itemIndex });
		if (!isSuccess(current)) {
			throw spnidApiError(this.getNode(), current, { itemIndex });
		}
		const etag = getHeader(current, 'etag');
		return await spnidApiRawRequest.call(this, 'PATCH', `${listingPath}/inventory`, {
			body,
			headers: etag === undefined ? {} : { 'If-Match': etag },
			itemIndex,
		});
	};

	let response = await attempt();
	if (response.statusCode === 412) {
		response = await attempt();
	}
	if (!isSuccess(response)) {
		throw spnidApiError(this.getNode(), response, { itemIndex });
	}
	return response.body !== null && typeof response.body === 'object'
		? (response.body as IDataObject)
		: {};
}

export class Spnid implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Spnid',
		name: 'spnid',
		icon: { light: 'file:../../icons/spnid.svg', dark: 'file:../../icons/spnid.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description: 'Consume the Spnid API',
		defaults: {
			name: 'Spnid',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'spnidApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Category', value: 'category' },
					{ name: 'Listing', value: 'listing' },
					{ name: 'Order', value: 'order' },
				],
				default: 'listing',
			},
			...listingOperations,
			...listingFields,
			...orderOperations,
			...orderFields,
			...categoryOperations,
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				let result: IDataObject | IDataObject[] = {};

				if (resource === 'listing') {
					if (operation === 'create') {
						const body = buildListingCreateBody(
							this.getNodeParameter('title', i) as string,
							this.getNodeParameter('priceAmount', i) as number,
							this.getNodeParameter('priceCurrency', i) as string,
							this.getNodeParameter('quantity', i) as number,
							this.getNodeParameter('additionalFields', i, {}) as IDataObject,
						);
						result = await spnidApiRequest.call(this, 'POST', '/v1/listings', {
							body,
							itemIndex: i,
						});
					} else if (operation === 'getAll') {
						const returnAll = this.getNodeParameter('returnAll', i) as boolean;
						const limit = returnAll ? undefined : (this.getNodeParameter('limit', i) as number);
						const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
						result = await spnidApiRequestAllItems.call(
							this,
							'/v1/listings',
							compact({ status: filters.status }),
							limit,
							i,
						);
					} else {
						const listingId = this.getNodeParameter('listingId', i) as string;
						const listingPath = `/v1/listings/${pathSegment(this.getNode(), listingId, i)}`;

						if (operation === 'get') {
							result = await spnidApiRequest.call(this, 'GET', listingPath, { itemIndex: i });
						} else if (operation === 'update') {
							const body = buildListingUpdateBody(
								this.getNodeParameter('additionalFields', i, {}) as IDataObject,
							);
							result = await spnidApiRequest.call(this, 'PATCH', listingPath, {
								body,
								headers: { 'Content-Type': 'application/merge-patch+json' },
								itemIndex: i,
							});
						} else if (operation === 'publish' || operation === 'pause') {
							result = await spnidApiRequest.call(this, 'POST', `${listingPath}/${operation}`, {
								itemIndex: i,
							});
						} else if (operation === 'updateInventory') {
							const body = buildInventoryBody(
								this.getNodeParameter('additionalFields', i, {}) as IDataObject,
							);
							result = await updateListingInventory.call(this, listingId, body, i);
						} else if (operation === 'addPhoto') {
							result = await spnidApiRequest.call(this, 'POST', `${listingPath}/photos`, {
								body: { url: this.getNodeParameter('url', i) as string },
								itemIndex: i,
							});
						}
					}
				} else if (resource === 'order') {
					if (operation === 'getAll') {
						const returnAll = this.getNodeParameter('returnAll', i) as boolean;
						const limit = returnAll ? undefined : (this.getNodeParameter('limit', i) as number);
						const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
						result = await spnidApiRequestAllItems.call(
							this,
							'/v1/orders',
							compact({ status: filters.status }),
							limit,
							i,
						);
					} else {
						const orderId = this.getNodeParameter('orderId', i) as string;
						const orderPath = `/v1/orders/${pathSegment(this.getNode(), orderId, i)}`;

						if (operation === 'get') {
							result = await spnidApiRequest.call(this, 'GET', orderPath, { itemIndex: i });
						} else if (operation === 'markAsShipped') {
							const body = buildShipmentBody(
								this.getNodeParameter('trackingNumber', i) as string,
								this.getNodeParameter('additionalFields', i, {}) as IDataObject,
							);
							result = await spnidApiRequest.call(this, 'POST', `${orderPath}/shipment`, {
								body,
								itemIndex: i,
							});
						}
					}
				} else if (resource === 'category') {
					if (operation === 'getAll') {
						const response = await spnidApiRequest.call(this, 'GET', '/v1/categories', {
							itemIndex: i,
						});
						result = Array.isArray(response.data) ? (response.data as IDataObject[]) : [];
					}
				}

				const outputs = Array.isArray(result) ? result : [result];
				for (const output of outputs) {
					returnData.push({ json: output, pairedItem: { item: i } });
				}
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: (error as Error).message },
						pairedItem: { item: i },
					});
					continue;
				}
				if (error instanceof NodeApiError) {
					// Returns the same error: its message is the `detail` of the Spnid answer.
					throw new NodeApiError(this.getNode(), error as unknown as JsonObject, {
						itemIndex: i,
					});
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}

		return [returnData];
	}
}
