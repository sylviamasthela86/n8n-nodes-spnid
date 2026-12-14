'use strict';

// Tests of the two nodes with a fake n8n context and fake HTTP answers.
// No request leaves the machine: httpRequestWithAuthentication is replaced.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { NodeApiError } = require('n8n-workflow');

const { Spnid } = require('../dist/nodes/Spnid/Spnid.node.js');
const {
	SpnidTrigger,
	WEBHOOK_URL_REFUSED_MESSAGE,
} = require('../dist/nodes/SpnidTrigger/SpnidTrigger.node.js');
const transport = require('../dist/nodes/Spnid/shared/transport.js');
const { SpnidApi } = require('../dist/credentials/SpnidApi.credentials.js');

// No test really waits: the 429 retry records the wait instead of sleeping.
const waits = [];
transport.rateLimitRetry.wait = async (milliseconds) => {
	waits.push(milliseconds);
};
test.beforeEach(() => {
	waits.length = 0;
});

const NODE = {
	id: 'node-1',
	name: 'Spnid',
	type: 'n8n-nodes-spnid.spnid',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A fake HTTP layer: answers in order and records every request. */
function fakeHttp(answers) {
	const requests = [];
	const queue = [...answers];
	return {
		requests,
		async httpRequestWithAuthentication(credentialType, options) {
			requests.push({ credentialType, ...options });
			const next = queue.shift();
			if (next === undefined) {
				throw new Error(`unexpected request ${options.method} ${options.url}`);
			}
			return { statusCode: 200, headers: {}, body: {}, ...next };
		},
	};
}

function problem(status, extra = {}) {
	return {
		statusCode: status,
		headers: { 'content-type': 'application/problem+json' },
		body: {
			type: 'https://spnid.com/developers/errors/example',
			title: 'Example',
			status,
			request_id: 'req_0123456789abcdef01234567',
			...extra,
		},
	};
}

function executeContext(params, http, { continueOnFail = false, items = 1 } = {}) {
	return {
		getInputData: () => Array.from({ length: items }, () => ({ json: {} })),
		getNodeParameter: (name, _index, fallback) => {
			if (Object.prototype.hasOwnProperty.call(params, name)) {
				return params[name];
			}
			if (fallback !== undefined) {
				return fallback;
			}
			throw new Error(`missing parameter ${name}`);
		},
		getNode: () => NODE,
		continueOnFail: () => continueOnFail,
		helpers: http,
	};
}

async function run(params, answers, options) {
	const http = fakeHttp(answers);
	const output = await new Spnid().execute.call(executeContext(params, http, options));
	return { output: output[0], requests: http.requests };
}

test('every request goes to api.spnid.com/v1 with the spnidApi credential', async () => {
	const { requests } = await run(
		{ resource: 'listing', operation: 'get', listingId: 'prd_0123456789abcdefghjkmnpq' },
		[{ body: { id: 'prd_0123456789abcdefghjkmnpq' } }],
	);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].credentialType, 'spnidApi');
	assert.equal(requests[0].method, 'GET');
	assert.equal(requests[0].url, 'https://api.spnid.com/v1/listings/prd_0123456789abcdefghjkmnpq');
	assert.equal(requests[0].headers['Idempotency-Key'], undefined);
});

test('create listing: POST with a new Idempotency-Key and only the filled fields', async () => {
	const { output, requests } = await run(
		{
			resource: 'listing',
			operation: 'create',
			title: 'Mug',
			priceAmount: 2500,
			priceCurrency: 'USD',
			quantity: 10,
			additionalFields: { sku: '', brand: 'Acme' },
		},
		[{ statusCode: 201, body: { id: 'prd_0123456789abcdefghjkmnpq', status: 'draft' } }],
	);
	assert.equal(requests[0].method, 'POST');
	assert.equal(requests[0].url, 'https://api.spnid.com/v1/listings');
	assert.match(requests[0].headers['Idempotency-Key'], UUID);
	assert.deepEqual(requests[0].body, {
		brand: 'Acme',
		title: 'Mug',
		price: { amount: 2500, currency: 'USD' },
		quantity: 10,
	});
	assert.deepEqual(output, [
		{ json: { id: 'prd_0123456789abcdefghjkmnpq', status: 'draft' }, pairedItem: { item: 0 } },
	]);
});

test('two POSTs never share an Idempotency-Key', async () => {
	const { requests } = await run(
		{ resource: 'listing', operation: 'publish', listingId: 'prd_0123456789abcdefghjkmnpq' },
		[{ body: {} }, { body: {} }],
		{ items: 2 },
	);
	assert.equal(requests.length, 2);
	assert.equal(
		requests[0].url,
		'https://api.spnid.com/v1/listings/prd_0123456789abcdefghjkmnpq/publish',
	);
	assert.notEqual(requests[0].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key']);
});

test('update listing: JSON Merge Patch of the filled fields only', async () => {
	const { requests } = await run(
		{
			resource: 'listing',
			operation: 'update',
			listingId: 'prd_0123456789abcdefghjkmnpq',
			additionalFields: { title: 'Blue mug', description: '' },
		},
		[{ body: { id: 'prd_0123456789abcdefghjkmnpq' } }],
	);
	assert.equal(requests[0].method, 'PATCH');
	assert.equal(requests[0].headers['Content-Type'], 'application/merge-patch+json');
	assert.equal(requests[0].headers['Idempotency-Key'], undefined);
	assert.deepEqual(requests[0].body, { title: 'Blue mug' });
});

test('update price or stock: reads the ETag and sends it in If-Match', async () => {
	const { requests } = await run(
		{
			resource: 'listing',
			operation: 'updateInventory',
			listingId: 'prd_0123456789abcdefghjkmnpq',
			additionalFields: { quantity: 8 },
		},
		[{ headers: { etag: 'W/"abc-br"' }, body: {} }, { body: { quantity: 8 } }],
	);
	assert.equal(requests.length, 2);
	assert.equal(requests[0].method, 'GET');
	assert.equal(requests[1].method, 'PATCH');
	assert.equal(
		requests[1].url,
		'https://api.spnid.com/v1/listings/prd_0123456789abcdefghjkmnpq/inventory',
	);
	assert.equal(requests[1].headers['If-Match'], 'W/"abc-br"');
	assert.deepEqual(requests[1].body, { quantity: 8 });
});

test('update price or stock: on 412 it reads again and retries once', async () => {
	const { output, requests } = await run(
		{
			resource: 'listing',
			operation: 'updateInventory',
			listingId: 'prd_0123456789abcdefghjkmnpq',
			additionalFields: { priceAmount: 1999 },
		},
		[
			{ headers: { etag: '"v1"' } },
			problem(412, { detail: 'The listing changed.' }),
			{ headers: { etag: '"v2"' } },
			{ body: { price: { amount: 1999, currency: 'USD' } } },
		],
	);
	assert.equal(requests.length, 4);
	assert.equal(requests[1].headers['If-Match'], '"v1"');
	assert.equal(requests[3].headers['If-Match'], '"v2"');
	assert.deepEqual(output[0].json, { price: { amount: 1999, currency: 'USD' } });
});

test('update price or stock: a second 412 is shown as the error', async () => {
	await assert.rejects(
		run(
			{
				resource: 'listing',
				operation: 'updateInventory',
				listingId: 'prd_0123456789abcdefghjkmnpq',
				additionalFields: { quantity: 1 },
			},
			[
				{ headers: { etag: '"v1"' } },
				problem(412, { detail: 'The listing changed.' }),
				{ headers: { etag: '"v2"' } },
				problem(412, { detail: 'The listing changed again.' }),
			],
		),
		(error) => error instanceof NodeApiError && error.message === 'The listing changed again.',
	);
});

test('errors: NodeApiError with the problem detail as message, reason and request_id below', async () => {
	await assert.rejects(
		run({ resource: 'listing', operation: 'publish', listingId: 'prd_0123456789abcdefghjkmnpq' }, [
			problem(409, { detail: 'The listing needs at least one photo.', reason: 'needs_image' }),
		]),
		(error) => {
			assert.ok(error instanceof NodeApiError);
			assert.equal(error.message, 'The listing needs at least one photo.');
			assert.equal(error.httpCode, '409');
			assert.match(error.description, /reason: needs_image/);
			assert.match(error.description, /request_id: req_0123456789abcdef01234567/);
			return true;
		},
	);
});

test('429: waits the Retry-After seconds and sends the request again', async () => {
	const answers = [
		{ ...problem(429, { detail: 'Too many requests.' }), headers: { 'Retry-After': '2' } },
		{ body: { id: 'ord_0123456789abcdefghjkmnpq' } },
	];
	const { output, requests } = await run(
		{ resource: 'order', operation: 'get', orderId: 'ord_0123456789abcdefghjkmnpq' },
		answers,
	);
	assert.equal(requests.length, 2);
	assert.deepEqual(waits, [2000]);
	assert.deepEqual(output[0].json, { id: 'ord_0123456789abcdefghjkmnpq' });
});

test('429: a retried POST keeps the same Idempotency-Key', async () => {
	const { requests } = await run(
		{ resource: 'listing', operation: 'publish', listingId: 'prd_0123456789abcdefghjkmnpq' },
		[
			{ ...problem(429), headers: { 'retry-after': '1' } },
			{ ...problem(429), headers: { 'retry-after': '1' } },
			{ body: {} },
		],
	);
	assert.equal(requests.length, 3);
	assert.match(requests[0].headers['Idempotency-Key'], UUID);
	assert.equal(requests[1].headers['Idempotency-Key'], requests[0].headers['Idempotency-Key']);
	assert.equal(requests[2].headers['Idempotency-Key'], requests[0].headers['Idempotency-Key']);
});

test('429: at most 3 retries, then the last 429 is shown', async () => {
	const http = fakeHttp([
		{ ...problem(429, { detail: 'Too many requests 1.' }), headers: { 'Retry-After': '1' } },
		{ ...problem(429, { detail: 'Too many requests 2.' }), headers: { 'Retry-After': '1' } },
		{ ...problem(429, { detail: 'Too many requests 3.' }), headers: { 'Retry-After': '1' } },
		{ ...problem(429, { detail: 'Too many requests 4.' }), headers: { 'Retry-After': '1' } },
	]);
	await assert.rejects(
		new Spnid().execute.call(
			executeContext(
				{ resource: 'order', operation: 'get', orderId: 'ord_0123456789abcdefghjkmnpq' },
				http,
			),
		),
		(error) =>
			error instanceof NodeApiError &&
			error.message === 'Too many requests 4.' &&
			error.httpCode === '429',
	);
	assert.equal(http.requests.length, 4);
	assert.deepEqual(waits, [1000, 1000, 1000]);
});

test('429: without a numeric Retry-After it waits 1 second, and never more than 30', async () => {
	const { requests } = await run(
		{ resource: 'order', operation: 'get', orderId: 'ord_0123456789abcdefghjkmnpq' },
		[
			problem(429),
			{ ...problem(429), headers: { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' } },
			{ ...problem(429), headers: { 'Retry-After': '120' } },
			{ body: {} },
		],
	);
	assert.equal(requests.length, 4);
	assert.deepEqual(waits, [1000, 1000, 30000]);
});

test('errors: with Continue On Fail the item carries the message', async () => {
	const { output } = await run(
		{ resource: 'order', operation: 'get', orderId: 'ord_0123456789abcdefghjkmnpq' },
		[problem(404, { detail: 'No such order.' })],
		{ continueOnFail: true },
	);
	assert.deepEqual(output, [{ json: { error: 'No such order.' }, pairedItem: { item: 0 } }]);
});

test('get many: follows next_page_token and stops at the limit', async () => {
	const { output, requests } = await run(
		{
			resource: 'order',
			operation: 'getAll',
			returnAll: false,
			limit: 3,
			filters: { status: 'to_ship' },
		},
		[
			{ body: { data: [{ id: 'a' }, { id: 'b' }], next_page_token: 'page-2' } },
			{ body: { data: [{ id: 'c' }, { id: 'd' }], next_page_token: 'page-3' } },
		],
	);
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[0].qs, { status: 'to_ship', limit: 3 });
	assert.deepEqual(requests[1].qs, { status: 'to_ship', limit: 1, page_token: 'page-2' });
	assert.deepEqual(
		output.map((item) => item.json.id),
		['a', 'b', 'c'],
	);
});

test('get many: Return All reads every page and sends no empty filter', async () => {
	const { output, requests } = await run(
		{ resource: 'listing', operation: 'getAll', returnAll: true, filters: {} },
		[
			{ body: { data: [{ id: 'a' }], next_page_token: 'p2' } },
			{ body: { data: [{ id: 'b' }], next_page_token: null } },
		],
	);
	assert.deepEqual(requests[0].qs, { limit: 100 });
	assert.deepEqual(requests[1].qs, { limit: 100, page_token: 'p2' });
	assert.equal(output.length, 2);
});

test('mark as shipped: POST with tracking number and no empty carrier', async () => {
	const { requests } = await run(
		{
			resource: 'order',
			operation: 'markAsShipped',
			orderId: 'ord_0123456789abcdefghjkmnpq',
			trackingNumber: '1Z999AA10123456784',
			additionalFields: { carrier: '' },
		},
		[{ body: { id: 'ord_0123456789abcdefghjkmnpq', status: 'shipped' } }],
	);
	assert.equal(
		requests[0].url,
		'https://api.spnid.com/v1/orders/ord_0123456789abcdefghjkmnpq/shipment',
	);
	assert.match(requests[0].headers['Idempotency-Key'], UUID);
	assert.deepEqual(requests[0].body, { tracking_number: '1Z999AA10123456784' });
});

test('add photo: POST with the image address', async () => {
	const { requests } = await run(
		{
			resource: 'listing',
			operation: 'addPhoto',
			listingId: 'prd_0123456789abcdefghjkmnpq',
			url: 'https://example.com/photos/mug-blue.jpg',
		},
		[{ statusCode: 201, body: {} }],
	);
	assert.equal(
		requests[0].url,
		'https://api.spnid.com/v1/listings/prd_0123456789abcdefghjkmnpq/photos',
	);
	assert.deepEqual(requests[0].body, { url: 'https://example.com/photos/mug-blue.jpg' });
});

test('categories: one item per category', async () => {
	const { output } = await run({ resource: 'category', operation: 'getAll' }, [
		{
			body: {
				data: [
					{ id: 1, name: 'Home', parent_id: null },
					{ id: 2, name: 'Mugs', parent_id: 1 },
				],
			},
		},
	]);
	assert.equal(output.length, 2);
	assert.equal(output[1].json.name, 'Mugs');
});

/* -------------------------------------------------------------------------- */
/*                                Spnid Trigger                               */
/* -------------------------------------------------------------------------- */

const PREFIX = ['wh', 'sec', '_'].join('');
const signingValue =
	PREFIX + Buffer.from(['trigger', 'test', 'material'].join(' ')).toString('base64');

const warnings = [];

function hookContext(staticData, http, params = {}) {
	return {
		logger: { warn: (message) => warnings.push(message) },
		getWorkflowStaticData: () => staticData,
		getNodeWebhookUrl: () => 'https://n8n.example.com/webhook/abc/webhook',
		getNodeParameter: (name, fallback) => (name in params ? params[name] : fallback),
		getNode: () => NODE,
		helpers: http,
	};
}

test('trigger create: registers the n8n URL with the chosen events and keeps id and secret', async () => {
	const staticData = {};
	const http = fakeHttp([
		{
			statusCode: 201,
			body: { id: 'whe_0123456789abcdefghjkmnpq', secret: signingValue, status: 'enabled' },
		},
	]);
	const created = await new SpnidTrigger().webhookMethods.default.create.call(
		hookContext(staticData, http, { events: ['order.paid', 'order.shipped'] }),
	);
	assert.equal(created, true);
	assert.equal(http.requests[0].method, 'POST');
	assert.equal(http.requests[0].url, 'https://api.spnid.com/v1/webhook_endpoints');
	assert.match(http.requests[0].headers['Idempotency-Key'], UUID);
	assert.deepEqual(http.requests[0].body, {
		url: 'https://n8n.example.com/webhook/abc/webhook',
		description: 'n8n',
		enabled_events: ['order.paid', 'order.shipped'],
	});
	assert.equal(staticData.webhookId, 'whe_0123456789abcdefghjkmnpq');
	assert.equal(staticData.webhookSecret, signingValue);
});

test('trigger create: a 422 shows the approved message, with the reason of Spnid below', async () => {
	assert.equal(WEBHOOK_URL_REFUSED_MESSAGE, 'Spnid refused this webhook address.');
	const http = fakeHttp([
		problem(422, {
			detail: 'The url must be a public https address.',
			errors: [{ field: 'url', message: 'The url must use port 443.' }],
		}),
	]);
	await assert.rejects(
		new SpnidTrigger().webhookMethods.default.create.call(
			hookContext({}, http, { events: ['order.paid'] }),
		),
		(error) => {
			assert.ok(error instanceof NodeApiError);
			assert.equal(error.message, 'Spnid refused this webhook address.');
			assert.equal(error.httpCode, '422');
			assert.ok(error.description.startsWith('The url must be a public https address.'));
			assert.match(error.description, /url: The url must use port 443\./);
			assert.match(error.description, /request_id: req_0123456789abcdef01234567/);
			return true;
		},
	);
});

test('trigger checkExists: false without a stored endpoint', async () => {
	const http = fakeHttp([]);
	assert.equal(
		await new SpnidTrigger().webhookMethods.default.checkExists.call(hookContext({}, http)),
		false,
	);
	assert.equal(http.requests.length, 0);
});

const HOOK_URL = 'https://n8n.example.com/webhook/abc/webhook';

/** The endpoint as Spnid returns it, for the URL and events of hookContext. */
function storedEndpoint(extra = {}) {
	return {
		id: 'whe_0123456789abcdefghjkmnpq',
		url: HOOK_URL,
		enabled_events: ['order.paid', 'order.shipped'],
		status: 'enabled',
		...extra,
	};
}

const HOOK_EVENTS = { events: ['order.shipped', 'order.paid'] };

test('trigger checkExists: true for an enabled endpoint', async () => {
	const staticData = { webhookId: 'whe_0123456789abcdefghjkmnpq', webhookSecret: signingValue };
	const http = fakeHttp([{ body: storedEndpoint() }]);
	assert.equal(
		await new SpnidTrigger().webhookMethods.default.checkExists.call(
			hookContext(staticData, http, HOOK_EVENTS),
		),
		true,
	);
	assert.equal(
		http.requests[0].url,
		'https://api.spnid.com/v1/webhook_endpoints/whe_0123456789abcdefghjkmnpq',
	);
});

test('trigger checkExists: 404 means gone', async () => {
	const staticData = { webhookId: 'whe_0123456789abcdefghjkmnpq', webhookSecret: signingValue };
	const http = fakeHttp([problem(404, { detail: 'Not found.' })]);
	assert.equal(
		await new SpnidTrigger().webhookMethods.default.checkExists.call(hookContext(staticData, http)),
		false,
	);
	assert.deepEqual(staticData, {});
});

test('trigger checkExists: a disabled endpoint is deleted', async () => {
	const staticData = { webhookId: 'whe_0123456789abcdefghjkmnpq', webhookSecret: signingValue };
	const http = fakeHttp([
		{ body: storedEndpoint({ status: 'disabled', disabled_reason: 'failing' }) },
		{ statusCode: 204, body: '' },
	]);
	assert.equal(
		await new SpnidTrigger().webhookMethods.default.checkExists.call(
			hookContext(staticData, http, HOOK_EVENTS),
		),
		false,
	);
	assert.equal(http.requests[1].method, 'DELETE');
	assert.deepEqual(staticData, {});
});

test('trigger checkExists: another URL is not this webhook, and nothing is deleted or cleared', async () => {
	for (const url of ['https://n8n.example.com/webhook-test/abc/webhook', undefined]) {
		const staticData = { webhookId: 'whe_0123456789abcdefghjkmnpq', webhookSecret: signingValue };
		const http = fakeHttp([{ body: storedEndpoint({ url }) }]);
		assert.equal(
			await new SpnidTrigger().webhookMethods.default.checkExists.call(
				hookContext(staticData, http, HOOK_EVENTS),
			),
			false,
		);
		assert.equal(http.requests.length, 1);
		assert.equal(http.requests[0].method, 'GET');
		assert.deepEqual(staticData, {
			webhookId: 'whe_0123456789abcdefghjkmnpq',
			webhookSecret: signingValue,
		});
	}
});

test('trigger checkExists: other events are not this webhook, and nothing is deleted or cleared', async () => {
	const staticData = { webhookId: 'whe_0123456789abcdefghjkmnpq', webhookSecret: signingValue };
	const http = fakeHttp([{ body: storedEndpoint({ enabled_events: ['order.paid'] }) }]);
	assert.equal(
		await new SpnidTrigger().webhookMethods.default.checkExists.call(
			hookContext(staticData, http, HOOK_EVENTS),
		),
		false,
	);
	assert.equal(http.requests.length, 1);
	assert.deepEqual(staticData, {
		webhookId: 'whe_0123456789abcdefghjkmnpq',
		webhookSecret: signingValue,
	});
});

test('trigger checkExists: a disabled endpoint of another URL is not deleted', async () => {
	const staticData = { webhookId: 'whe_0123456789abcdefghjkmnpq', webhookSecret: signingValue };
	const http = fakeHttp([
		{
			body: storedEndpoint({
				url: 'https://n8n.example.com/webhook-test/abc/webhook',
				status: 'disabled',
			}),
		},
	]);
	assert.equal(
		await new SpnidTrigger().webhookMethods.default.checkExists.call(
			hookContext(staticData, http, HOOK_EVENTS),
		),
		false,
	);
	assert.equal(http.requests.length, 1);
	assert.equal(staticData.webhookId, 'whe_0123456789abcdefghjkmnpq');
});

test('trigger checkExists: no events chosen matches an endpoint that sends every event', async () => {
	const staticData = { webhookId: 'whe_0123456789abcdefghjkmnpq', webhookSecret: signingValue };
	const all = [
		'order.paid',
		'order.shipped',
		'order.delivered',
		'order.cancelled',
		'order.refunded',
		'order.disputed',
	];
	const http = fakeHttp([{ body: storedEndpoint({ enabled_events: all }) }]);
	assert.equal(
		await new SpnidTrigger().webhookMethods.default.checkExists.call(
			hookContext(staticData, http, { events: [] }),
		),
		true,
	);
});

test('trigger delete: 204 and 404 both count as deleted', async () => {
	for (const answer of [{ statusCode: 204, body: '' }, problem(404)]) {
		const staticData = { webhookId: 'whe_0123456789abcdefghjkmnpq', webhookSecret: signingValue };
		const http = fakeHttp([answer]);
		assert.equal(
			await new SpnidTrigger().webhookMethods.default.delete.call(hookContext(staticData, http)),
			true,
		);
		assert.equal(http.requests[0].method, 'DELETE');
		assert.deepEqual(staticData, {});
	}
});

test('429: the trigger hooks retry too', async () => {
	const staticData = { webhookId: 'whe_0123456789abcdefghjkmnpq', webhookSecret: signingValue };
	const http = fakeHttp([
		{ ...problem(429), headers: { 'Retry-After': '3' } },
		{ statusCode: 204, body: '' },
	]);
	assert.equal(
		await new SpnidTrigger().webhookMethods.default.delete.call(hookContext(staticData, http)),
		true,
	);
	assert.equal(http.requests.length, 2);
	assert.deepEqual(waits, [3000]);
});

test('trigger delete: another error is shown', async () => {
	const staticData = { webhookId: 'whe_0123456789abcdefghjkmnpq', webhookSecret: signingValue };
	const http = fakeHttp([problem(500, { detail: 'Something broke.' })]);
	await assert.rejects(
		new SpnidTrigger().webhookMethods.default.delete.call(hookContext(staticData, http)),
		(error) => error instanceof NodeApiError && error.message === 'Something broke.',
	);
});

function signedDelivery(payload, { value = signingValue, timestamp } = {}) {
	const raw = JSON.stringify(payload);
	const id = 'evt_0123456789abcdefghjkmnpq';
	const ts = String(timestamp ?? Math.floor(Date.now() / 1000));
	const hmac = createHmac('sha256', Buffer.from(value.slice(PREFIX.length), 'base64'));
	hmac.update(`${id}.${ts}.${raw}`);
	return {
		raw,
		headers: {
			'webhook-id': id,
			'webhook-timestamp': ts,
			'webhook-signature': `v1,${hmac.digest('base64')}`,
		},
	};
}

function webhookContext(delivery, http, params = {}) {
	const response = { statusCode: undefined, ended: false };
	return {
		response,
		context: {
			getRequestObject: () => ({ rawBody: Buffer.from(delivery.raw, 'utf8') }),
			getResponseObject: () => ({
				status(code) {
					response.statusCode = code;
					return this;
				},
				end() {
					response.ended = true;
					return this;
				},
			}),
			getHeaderData: () => delivery.headers,
			getBodyData: () => JSON.parse(delivery.raw),
			getWorkflowStaticData: () => ({
				webhookId: 'whe_0123456789abcdefghjkmnpq',
				webhookSecret: signingValue,
			}),
			getNodeParameter: (name, fallback) => (name in params ? params[name] : fallback),
			getNode: () => NODE,
			helpers: {
				...http,
				returnJsonArray: (items) => items.map((json) => ({ json })),
			},
		},
	};
}

const orderPaid = {
	type: 'order.paid',
	timestamp: '2026-12-02T10:15:00Z',
	data: {
		object: 'order',
		id: 'ord_0123456789abcdefghjkmnpq',
		number: 'ORD-6B04481866DD9',
		status: 'to_ship',
		payment_status: 'paid',
	},
};

test('trigger webhook: a signed notification starts the workflow with the full order', async () => {
	const http = fakeHttp([
		{ body: { id: 'ord_0123456789abcdefghjkmnpq', number: 'ORD-6B04481866DD9' } },
	]);
	const { context } = webhookContext(signedDelivery(orderPaid), http);
	const result = await new SpnidTrigger().webhook.call(context);
	assert.equal(
		http.requests[0].url,
		'https://api.spnid.com/v1/orders/ord_0123456789abcdefghjkmnpq',
	);
	assert.deepEqual(result.workflowData[0][0].json, {
		id: 'evt_0123456789abcdefghjkmnpq',
		type: 'order.paid',
		timestamp: '2026-12-02T10:15:00Z',
		data: orderPaid.data,
		order: { id: 'ord_0123456789abcdefghjkmnpq', number: 'ORD-6B04481866DD9' },
	});
});

test('trigger webhook: the old top-level Include Order off still makes no API call', async () => {
	const http = fakeHttp([]);
	const { context } = webhookContext(signedDelivery(orderPaid), http, { includeOrder: false });
	const result = await new SpnidTrigger().webhook.call(context);
	assert.equal(http.requests.length, 0);
	assert.equal(result.workflowData[0][0].json.order, undefined);
});

test('trigger webhook: Include Order off under Options makes no API call', async () => {
	const http = fakeHttp([]);
	const { context } = webhookContext(signedDelivery(orderPaid), http, {
		options: { includeOrder: false },
	});
	const result = await new SpnidTrigger().webhook.call(context);
	assert.equal(http.requests.length, 0);
	assert.equal(result.workflowData[0][0].json.order, undefined);
});

test('trigger webhook: Options wins over the old top-level Include Order', async () => {
	const http = fakeHttp([{ body: { id: 'ord_0123456789abcdefghjkmnpq' } }]);
	const { context } = webhookContext(signedDelivery(orderPaid), http, {
		includeOrder: false,
		options: { includeOrder: true },
	});
	const result = await new SpnidTrigger().webhook.call(context);
	assert.equal(http.requests.length, 1);
	assert.deepEqual(result.workflowData[0][0].json.order, { id: 'ord_0123456789abcdefghjkmnpq' });
});

test('trigger form: Include Order is an option, not a top-level field', () => {
	const properties = new SpnidTrigger().description.properties;
	assert.deepEqual(
		properties.map((property) => property.name),
		['events', 'options'],
	);
	const options = properties[1];
	assert.equal(options.type, 'collection');
	assert.deepEqual(
		options.options.map((option) => [option.name, option.default]),
		[['includeOrder', true]],
	);
});

test('trigger webhook: a wrong signature gets 401 and no data', async () => {
	const other = PREFIX + Buffer.from('not the endpoint value').toString('base64');
	const http = fakeHttp([]);
	const { context, response } = webhookContext(signedDelivery(orderPaid, { value: other }), http);
	const result = await new SpnidTrigger().webhook.call(context);
	assert.deepEqual(result, { noWebhookResponse: true });
	assert.equal(response.statusCode, 401);
	assert.equal(response.ended, true);
	assert.equal(http.requests.length, 0);
});

test('trigger webhook: an old notification gets 401', async () => {
	const http = fakeHttp([]);
	const old = Math.floor(Date.now() / 1000) - 301;
	const { context, response } = webhookContext(signedDelivery(orderPaid, { timestamp: old }), http);
	const result = await new SpnidTrigger().webhook.call(context);
	assert.deepEqual(result, { noWebhookResponse: true });
	assert.equal(response.statusCode, 401);
});

test('trigger webhook: endpoint.ping is answered without starting the workflow', async () => {
	const http = fakeHttp([]);
	const ping = {
		type: 'endpoint.ping',
		timestamp: '2026-12-02T10:15:00Z',
		data: { object: 'webhook_endpoint', id: 'whe_0123456789abcdefghjkmnpq' },
	};
	const { context, response } = webhookContext(signedDelivery(ping), http);
	const result = await new SpnidTrigger().webhook.call(context);
	assert.deepEqual(result, {});
	assert.equal(response.statusCode, undefined);
	assert.equal(http.requests.length, 0);
});

/* -------------------------------------------------------------------------- */
/*                           IDs in the request path                          */
/* -------------------------------------------------------------------------- */

const INVALID_ID = 'That ID is not valid. Copy it from Spnid: it looks like prd_… or ord_…';

const BAD_IDS = [
	'.',
	'..',
	'../publish',
	'prd_0123456789abcdefghjkmnpq/../x',
	'%2e%2e',
	'prd 1',
	'',
	'   ',
	'a'.repeat(65),
];

test('IDs: a value that could change the path is refused before any request', async () => {
	const cases = [
		{ resource: 'listing', operation: 'get', field: 'listingId' },
		{ resource: 'listing', operation: 'publish', field: 'listingId' },
		{ resource: 'listing', operation: 'update', field: 'listingId' },
		{ resource: 'listing', operation: 'updateInventory', field: 'listingId' },
		{ resource: 'listing', operation: 'addPhoto', field: 'listingId' },
		{ resource: 'order', operation: 'get', field: 'orderId' },
		{ resource: 'order', operation: 'markAsShipped', field: 'orderId' },
	];
	for (const { resource, operation, field } of cases) {
		for (const id of BAD_IDS) {
			const http = fakeHttp([]);
			const params = {
				resource,
				operation,
				[field]: id,
				additionalFields: { quantity: 1 },
				url: 'https://example.com/a.jpg',
				trackingNumber: '1Z999',
			};
			await assert.rejects(
				new Spnid().execute.call(executeContext(params, http)),
				(error) => error.message === INVALID_ID,
				`${resource}.${operation} with ${JSON.stringify(id)}`,
			);
			assert.equal(http.requests.length, 0);
		}
	}
});

test('IDs: with Continue On Fail the item carries the ID message', async () => {
	const { output, requests } = await run(
		{ resource: 'order', operation: 'get', orderId: '..' },
		[],
		{ continueOnFail: true },
	);
	assert.equal(requests.length, 0);
	assert.deepEqual(output, [{ json: { error: INVALID_ID }, pairedItem: { item: 0 } }]);
});

test('IDs: spaces around a real ID are trimmed', async () => {
	const { requests } = await run(
		{ resource: 'order', operation: 'get', orderId: '  ord_0123456789abcdefghjkmnpq  ' },
		[{ body: {} }],
	);
	assert.equal(requests[0].url, 'https://api.spnid.com/v1/orders/ord_0123456789abcdefghjkmnpq');
});

test('IDs: a stored webhook endpoint ID that could change the path is refused', async () => {
	for (const method of ['checkExists', 'delete']) {
		for (const id of ['.', '..', '../x']) {
			const staticData = { webhookId: id, webhookSecret: signingValue };
			const http = fakeHttp([]);
			await assert.rejects(
				new SpnidTrigger().webhookMethods.default[method].call(
					hookContext(staticData, http, HOOK_EVENTS),
				),
				(error) => error.message === INVALID_ID,
			);
			assert.equal(http.requests.length, 0);
		}
	}
});

test('IDs: an order ID in a notification that could change the path is refused', async () => {
	const http = fakeHttp([]);
	const delivery = signedDelivery({ ...orderPaid, data: { ...orderPaid.data, id: '..' } });
	const { context } = webhookContext(delivery, http);
	await assert.rejects(
		new SpnidTrigger().webhook.call(context),
		(error) => error.message === INVALID_ID,
	);
	assert.equal(http.requests.length, 0);
});

/* -------------------------------------------------------------------------- */
/*                          Network errors keep no key                        */
/* -------------------------------------------------------------------------- */

const API_KEY = ['spk', 'live', 'N3tw0rkErr0rM4st3rK3yV4lu3'].join('_');

function failingHttp() {
	return {
		async httpRequestWithAuthentication(_credentialType, options) {
			const error = new Error('connect ECONNREFUSED 203.0.113.7:443');
			error.code = 'ECONNREFUSED';
			error.config = {
				url: options.url,
				headers: { ...options.headers, Authorization: `Bearer ${API_KEY}` },
			};
			error.request = { _header: `GET / HTTP/1.1\r\nAuthorization: Bearer ${API_KEY}\r\n` };
			error.response = { config: error.config };
			throw error;
		},
	};
}

function serialized(error) {
	const parts = { ...error, message: error.message, description: error.description };
	for (const key of ['cause', 'context', 'messages', 'errorResponse']) {
		try {
			parts[key] = JSON.parse(JSON.stringify(error[key] ?? null));
		} catch {
			parts[key] = String(error[key]);
		}
	}
	return JSON.stringify(parts) + String(error.stack);
}

test('network errors: the thrown error never carries the API key or the headers', async () => {
	await assert.rejects(
		new Spnid().execute.call(
			executeContext(
				{ resource: 'listing', operation: 'get', listingId: 'prd_0123456789abcdefghjkmnpq' },
				failingHttp(),
			),
		),
		(error) => {
			assert.ok(error instanceof NodeApiError);
			const text = serialized(error);
			assert.ok(!text.includes(API_KEY), text);
			assert.ok(!text.includes('Authorization'), text);
			assert.ok(text.includes('ECONNREFUSED'));
			return true;
		},
	);
});

test('network errors: the trigger hooks never carry the API key either', async () => {
	for (const method of ['create', 'delete']) {
		const staticData = { webhookId: 'whe_0123456789abcdefghjkmnpq', webhookSecret: signingValue };
		await assert.rejects(
			new SpnidTrigger().webhookMethods.default[method].call(
				hookContext(staticData, failingHttp(), HOOK_EVENTS),
			),
			(error) => {
				assert.ok(error instanceof NodeApiError);
				assert.ok(!serialized(error).includes(API_KEY));
				return true;
			},
		);
	}
});

/* -------------------------------------------------------------------------- */
/*                 checkExists and passing failures (429, 5xx)                */
/* -------------------------------------------------------------------------- */

const STORED = { webhookId: 'whe_0123456789abcdefghjkmnpq', webhookSecret: signingValue };

test('trigger checkExists: 429 or 5xx on the read keeps the endpoint (no DELETE, no POST)', async () => {
	for (const answers of [
		[problem(429), problem(429), problem(429), problem(429)],
		[problem(503, { detail: 'Down for a moment.' })],
		[problem(500)],
	]) {
		const staticData = { ...STORED, seenWebhookIds: { evt_a: 1 } };
		const http = fakeHttp(answers);
		assert.equal(
			await new SpnidTrigger().webhookMethods.default.checkExists.call(
				hookContext(staticData, http, HOOK_EVENTS),
			),
			true,
		);
		assert.ok(http.requests.every((request) => request.method === 'GET'));
		assert.deepEqual(staticData, { ...STORED, seenWebhookIds: { evt_a: 1 } });
	}
});

test('trigger checkExists: a network error on the read keeps the endpoint', async () => {
	const staticData = { ...STORED };
	warnings.length = 0;
	assert.equal(
		await new SpnidTrigger().webhookMethods.default.checkExists.call(
			hookContext(staticData, failingHttp(), HOOK_EVENTS),
		),
		true,
	);
	assert.deepEqual(staticData, STORED);
	assert.equal(warnings.length, 1);
	assert.equal(typeof warnings[0], 'string');
	assert.ok(!warnings[0].includes(API_KEY));
});

test('trigger checkExists: 401 on the read is still an error', async () => {
	const staticData = { ...STORED };
	const http = fakeHttp([problem(401, { detail: 'The API key is not valid.' })]);
	await assert.rejects(
		new SpnidTrigger().webhookMethods.default.checkExists.call(
			hookContext(staticData, http, HOOK_EVENTS),
		),
		(error) => error instanceof NodeApiError && error.httpCode === '401',
	);
	assert.equal(http.requests.length, 1);
	assert.deepEqual(staticData, STORED);
});

test('trigger checkExists: a disabled endpoint whose DELETE meets 429, 5xx or the network is kept', async () => {
	const disabled = { body: storedEndpoint({ status: 'disabled' }) };
	for (const second of [
		[problem(429), problem(429), problem(429), problem(429)],
		[problem(503)],
		null,
	]) {
		const staticData = { ...STORED };
		let http;
		if (second === null) {
			const first = fakeHttp([disabled]);
			let calls = 0;
			http = {
				requests: first.requests,
				async httpRequestWithAuthentication(credentialType, options) {
					calls++;
					if (calls === 1) {
						return first.httpRequestWithAuthentication(credentialType, options);
					}
					first.requests.push({ credentialType, ...options });
					throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
				},
			};
		} else {
			http = fakeHttp([disabled, ...second]);
		}
		assert.equal(
			await new SpnidTrigger().webhookMethods.default.checkExists.call(
				hookContext(staticData, http, HOOK_EVENTS),
			),
			true,
		);
		assert.equal(http.requests[0].method, 'GET');
		assert.ok(http.requests.slice(1).every((request) => request.method === 'DELETE'));
		assert.ok(http.requests.length >= 2);
		assert.deepEqual(staticData, STORED);
	}
});

test('trigger checkExists: a disabled endpoint whose DELETE answers 403 is still an error', async () => {
	const staticData = { ...STORED };
	const http = fakeHttp([
		{ body: storedEndpoint({ status: 'disabled' }) },
		problem(403, { detail: 'Not allowed.' }),
	]);
	await assert.rejects(
		new SpnidTrigger().webhookMethods.default.checkExists.call(
			hookContext(staticData, http, HOOK_EVENTS),
		),
		(error) => error instanceof NodeApiError && error.message === 'Not allowed.',
	);
});

/* -------------------------------------------------------------------------- */
/*                       Repeated deliveries (webhook-id)                     */
/* -------------------------------------------------------------------------- */

function webhookContextWith(staticData, delivery, http, params = {}) {
	const { context, response } = webhookContext(delivery, http, params);
	context.getWorkflowStaticData = () => staticData;
	return { context, response };
}

test('repeated delivery: the same webhook-id within 5 minutes is answered without a run', async () => {
	const staticData = { ...STORED };
	const delivery = signedDelivery(orderPaid);
	const http = fakeHttp([{ body: { id: 'ord_0123456789abcdefghjkmnpq' } }]);

	const first = await new SpnidTrigger().webhook.call(
		webhookContextWith(staticData, delivery, http).context,
	);
	assert.equal(first.workflowData.length, 1);
	assert.equal(typeof staticData.seenWebhookIds.evt_0123456789abcdefghjkmnpq, 'number');

	const { context, response } = webhookContextWith(staticData, delivery, http);
	const second = await new SpnidTrigger().webhook.call(context);
	assert.deepEqual(second, {});
	assert.equal(response.statusCode, undefined);
	assert.equal(http.requests.length, 1);
});

test('repeated delivery: another webhook-id is accepted', async () => {
	const now = Math.floor(Date.now() / 1000);
	const staticData = { ...STORED, seenWebhookIds: { evt_other: now } };
	const http = fakeHttp([]);
	const result = await new SpnidTrigger().webhook.call(
		webhookContextWith(staticData, signedDelivery(orderPaid), http, { includeOrder: false })
			.context,
	);
	assert.equal(result.workflowData.length, 1);
	assert.deepEqual(Object.keys(staticData.seenWebhookIds).sort(), [
		'evt_0123456789abcdefghjkmnpq',
		'evt_other',
	]);
});

test('repeated delivery: after 300 seconds the same webhook-id is accepted again', async () => {
	const now = Math.floor(Date.now() / 1000);
	const staticData = {
		...STORED,
		seenWebhookIds: { evt_0123456789abcdefghjkmnpq: now - 301, evt_old: now - 400 },
	};
	const http = fakeHttp([]);
	const result = await new SpnidTrigger().webhook.call(
		webhookContextWith(staticData, signedDelivery(orderPaid), http, { includeOrder: false })
			.context,
	);
	assert.equal(result.workflowData.length, 1);
	assert.deepEqual(Object.keys(staticData.seenWebhookIds), ['evt_0123456789abcdefghjkmnpq']);
	assert.ok(staticData.seenWebhookIds.evt_0123456789abcdefghjkmnpq >= now);
});

test('repeated delivery: a wrong signature never enters the list', async () => {
	const staticData = { ...STORED };
	const other = PREFIX + Buffer.from('not the endpoint value').toString('base64');
	const { context, response } = webhookContextWith(
		staticData,
		signedDelivery(orderPaid, { value: other }),
		fakeHttp([]),
	);
	const result = await new SpnidTrigger().webhook.call(context);
	assert.deepEqual(result, { noWebhookResponse: true });
	assert.equal(response.statusCode, 401);
	assert.deepEqual(staticData, STORED);
});

test('repeated delivery: endpoint.ping counts too', async () => {
	const staticData = { ...STORED };
	const ping = {
		type: 'endpoint.ping',
		timestamp: '2026-12-02T10:15:00Z',
		data: { object: 'webhook_endpoint', id: 'whe_0123456789abcdefghjkmnpq' },
	};
	const delivery = signedDelivery(ping);
	assert.deepEqual(
		await new SpnidTrigger().webhook.call(
			webhookContextWith(staticData, delivery, fakeHttp([])).context,
		),
		{},
	);
	assert.equal(typeof staticData.seenWebhookIds.evt_0123456789abcdefghjkmnpq, 'number');
	assert.deepEqual(
		await new SpnidTrigger().webhook.call(
			webhookContextWith(staticData, delivery, fakeHttp([])).context,
		),
		{},
	);
});

test('repeated delivery: the webhook-id is seen before the order is read', async () => {
	const staticData = { ...STORED };
	const delivery = signedDelivery(orderPaid);
	let during;
	const http = fakeHttp([{ body: { id: 'ord_0123456789abcdefghjkmnpq' } }]);
	const read = http.httpRequestWithAuthentication;
	http.httpRequestWithAuthentication = async (...args) => {
		// The same delivery again while the order is being read.
		const again = webhookContextWith(staticData, delivery, fakeHttp([]));
		during = await new SpnidTrigger().webhook.call(again.context);
		return await read(...args);
	};

	const first = await new SpnidTrigger().webhook.call(
		webhookContextWith(staticData, delivery, http).context,
	);
	assert.deepEqual(during, {});
	assert.equal(first.workflowData.length, 1);
	assert.equal(http.requests.length, 1);
	assert.equal(typeof staticData.seenWebhookIds.evt_0123456789abcdefghjkmnpq, 'number');
});

test('repeated delivery: a passing failure of the order read forgets the webhook-id', async () => {
	const failures = {
		'500': [problem(500, { detail: 'Something broke.' })],
		'503': [problem(503, { detail: 'Try again.' })],
		'429 after the retries': [problem(429), problem(429), problem(429), problem(429)],
	};
	for (const [name, answers] of Object.entries(failures)) {
		const now = Math.floor(Date.now() / 1000);
		const staticData = { ...STORED, seenWebhookIds: { evt_other: now } };
		const delivery = signedDelivery(orderPaid);
		await assert.rejects(
			new SpnidTrigger().webhook.call(
				webhookContextWith(staticData, delivery, fakeHttp(answers)).context,
			),
			(error) => error instanceof NodeApiError,
			name,
		);
		assert.deepEqual(Object.keys(staticData.seenWebhookIds), ['evt_other'], name);

		// Spnid's next try of the same delivery runs.
		const retry = await new SpnidTrigger().webhook.call(
			webhookContextWith(
				staticData,
				delivery,
				fakeHttp([{ body: { id: 'ord_0123456789abcdefghjkmnpq' } }]),
			).context,
		);
		assert.equal(retry.workflowData.length, 1, name);
	}
});

test('repeated delivery: a network error of the order read forgets the webhook-id', async () => {
	const staticData = { ...STORED };
	await assert.rejects(
		new SpnidTrigger().webhook.call(
			webhookContextWith(staticData, signedDelivery(orderPaid), failingHttp()).context,
		),
		(error) => error instanceof NodeApiError,
	);
	assert.equal(staticData.seenWebhookIds?.evt_0123456789abcdefghjkmnpq, undefined);
});

test('repeated delivery: a lasting failure of the order read keeps the webhook-id', async () => {
	for (const status of [403, 404]) {
		const staticData = { ...STORED };
		const delivery = signedDelivery(orderPaid);
		await assert.rejects(
			new SpnidTrigger().webhook.call(
				webhookContextWith(staticData, delivery, fakeHttp([problem(status, { detail: 'No.' })]))
					.context,
			),
			(error) => error instanceof NodeApiError && error.message === 'No.',
		);
		assert.equal(typeof staticData.seenWebhookIds.evt_0123456789abcdefghjkmnpq, 'number');

		const http = fakeHttp([]);
		const retry = await new SpnidTrigger().webhook.call(
			webhookContextWith(staticData, delivery, http).context,
		);
		assert.deepEqual(retry, {});
		assert.equal(http.requests.length, 0);
	}
});

test('repeated delivery: the list keeps at most 500 ids, dropping the oldest', async () => {
	const now = Math.floor(Date.now() / 1000);
	const seen = {};
	for (let i = 0; i < 500; i++) {
		seen[`evt_${String(i).padStart(4, '0')}`] = now - 250 + Math.floor(i / 10);
	}
	const staticData = { ...STORED, seenWebhookIds: seen };
	await new SpnidTrigger().webhook.call(
		webhookContextWith(staticData, signedDelivery(orderPaid), fakeHttp([]), {
			includeOrder: false,
		}).context,
	);
	const ids = Object.keys(staticData.seenWebhookIds);
	assert.equal(ids.length, 500);
	assert.ok(ids.includes('evt_0123456789abcdefghjkmnpq'));
	assert.ok(!ids.includes('evt_0000'));
	assert.ok(ids.includes('evt_0499'));
});

test('repeated delivery: checkExists and create leave the list alone, delete keeps it', async () => {
	const list = { evt_a: Math.floor(Date.now() / 1000) };
	const staticData = { ...STORED, seenWebhookIds: list };
	await new SpnidTrigger().webhookMethods.default.checkExists.call(
		hookContext(staticData, fakeHttp([{ body: storedEndpoint() }]), HOOK_EVENTS),
	);
	await new SpnidTrigger().webhookMethods.default.create.call(
		hookContext(
			staticData,
			fakeHttp([
				{
					statusCode: 201,
					body: { id: 'whe_0123456789abcdefghjkmnpq', secret: signingValue },
				},
			]),
			HOOK_EVENTS,
		),
	);
	assert.equal(staticData.seenWebhookIds, list);
	await new SpnidTrigger().webhookMethods.default.delete.call(
		hookContext(staticData, fakeHttp([{ statusCode: 204, body: '' }])),
	);
	assert.deepEqual(staticData, { seenWebhookIds: list });
});

/* -------------------------------------------------------------------------- */
/*                               Credential test                              */
/* -------------------------------------------------------------------------- */

test('credential test: GET /v1/me, and a 401 shows the approved message', () => {
	const credential = new SpnidApi();
	assert.deepEqual(credential.test.request, {
		baseURL: 'https://api.spnid.com',
		url: '/v1/me',
		method: 'GET',
	});
	assert.deepEqual(credential.test.rules, [
		{
			type: 'responseCode',
			properties: { value: 401, message: 'The API key is not valid.' },
		},
		{
			type: 'responseCode',
			properties: {
				value: 429,
				message:
					'The API key is not valid, or too many requests were sent. Check the key and try again in a moment.',
			},
		},
	]);
});

test('icons: the nodes and the credential use the Spnid logo', () => {
	const nodeIcon = { light: 'file:../../icons/spnid.svg', dark: 'file:../../icons/spnid.dark.svg' };
	assert.deepEqual(new SpnidApi().icon, {
		light: 'file:../icons/spnid.svg',
		dark: 'file:../icons/spnid.dark.svg',
	});
	assert.deepEqual(new Spnid().description.icon, nodeIcon);
	assert.deepEqual(new SpnidTrigger().description.icon, nodeIcon);
});
