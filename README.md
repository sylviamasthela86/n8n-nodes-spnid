# n8n-nodes-spnid

This is an n8n community node package. It lets you use the [Spnid](https://spnid.com) seller API in your n8n workflows.

It contains two nodes:

- **Spnid**: create and manage your listings, read and ship your orders, read the category list.
- **Spnid Trigger**: start a workflow when something happens to one of your orders (paid, shipped, delivered, cancelled, refunded, disputed).

[n8n](https://n8n.io/) is a [fair-code licensed](https://docs.n8n.io/reference/license/) workflow automation platform.

[Installation](#installation)
[Credentials](#credentials)
[Operations](#operations)
[Trigger](#trigger)
[Usage](#usage)
[Resources](#resources)

## Installation

Follow the [installation guide](https://docs.n8n.io/integrations/community-nodes/installation/) in the n8n community nodes documentation and install the package `n8n-nodes-spnid`.

## Credentials

The nodes use one credential, **Spnid API**, with a single field:

- **API Key**: your personal Spnid API key.

To get a key:

1. Open **API keys** in your Spnid seller dashboard.
2. Create a key. It is shown once: copy it.
3. In n8n, create a **Spnid API** credential and paste the key.

A key works only for the shop that created it. Test keys (`spk_test_…`) work on your test shop, so you can try a workflow without touching your real listings and orders.

n8n checks the key with `GET /v1/me` when you save the credential.

## Operations

### Listing

- **Create**: create a draft listing. Title, price (in cents) and quantity are required; the other fields are optional. A new listing is never on sale until you publish it.
- **Get**: get a listing.
- **Get Many**: get many listings, optionally filtered by status.
- **Update**: update a listing. Only the fields you fill in are sent.
- **Publish**: publish a listing. It needs at least one photo and a price above zero.
- **Pause**: pause a listing (take it off sale).
- **Update Price or Stock**: update the price, the stock or both. The node reads the listing first and sends its `ETag` in `If-Match`, so a sale that happened in the meantime is never overwritten. If the listing changed between the two calls, the node reads it again and retries once.
- **Add Photo**: add a photo to a listing from a public `https` address. Spnid downloads it and adds it as the last photo.

### Order

- **Get**: get an order.
- **Get Many**: get many orders, optionally filtered by status (`to_ship`, `shipped`, `delivered`).
- **Mark as Shipped**: mark an order as shipped with its tracking number. The buyer is notified. Send it again to correct the tracking number.

### Category

- **Get Many**: get the Spnid category tree. Use a category ID when you create or update a listing.

Every request goes to `https://api.spnid.com/v1`. Every `POST` is sent with a new `Idempotency-Key`. When Spnid refuses a request, the node shows the `detail` of the error, and under it the refused fields, the `reason` (on `409` errors) and the `request_id` to quote when you contact Spnid support.

## Trigger

The **Spnid Trigger** node starts a workflow when one of the selected events happens:

- Order Paid (`order.paid`)
- Order Shipped (`order.shipped`)
- Order Delivered (`order.delivered`)
- Order Cancelled (`order.cancelled`)
- Order Refunded (`order.refunded`)
- Order Disputed (`order.disputed`)

When you activate the workflow, the node creates a webhook endpoint on Spnid for the n8n webhook URL and the selected events. When you deactivate it, the node deletes the endpoint.

Every notification is signed (Standard Webhooks). The node checks the signature on the raw body and refuses notifications older than 5 minutes; a notification with a wrong signature gets `401` and does not start the workflow.

The notification itself is small: the event type, its time and the order ID, number, status and payment status. The node also reads the full order and adds it to the output as `order`; to turn this off, add the **Include Order** option under **Options** and switch it off.

Spnid sends webhooks only to public `https` addresses on port 443. If your n8n runs on `localhost` or behind a private address, set `N8N_WEBHOOK_URL` to a public `https` address first.

## Usage

Some examples:

- **Ship from your fulfilment tool**: Spnid Trigger (Order Paid) → your warehouse or label tool → Spnid (Order: Mark as Shipped) with the tracking number.
- **Keep stock in sync**: a schedule or your inventory system → Spnid (Listing: Update Price or Stock).
- **Publish from a spreadsheet**: Google Sheets → Spnid (Listing: Create) → Spnid (Listing: Add Photo) → Spnid (Listing: Publish).

Prices are in cents: `2500` is $25.00.

## Resources

- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)
- [Spnid API guides](https://spnid.com/developers/guides)
