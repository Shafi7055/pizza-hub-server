import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import Stripe from "stripe";
import { createApp } from "../src/create-app.js";
import { createToken, parseTokenLifetime, verifyToken } from "../src/auth.js";
import { isSupportedImage, uploadImageToImgBB } from "../src/image-upload.js";
import { createStore } from "../src/store.js";

async function listen(app) {
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address();
  return { server, base: `http://127.0.0.1:${address.port}` };
}

function stripeSignature(payload, secret) {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto.createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  return `t=${timestamp},v1=${signature}`;
}

test("health and public menu endpoints work", async () => {
  const store = {
    data: {
      users: [{ id: "admin", name: "Admin", email: "admin@test.com", passwordHash: "", role: "admin", status: "active" }],
      menuItems: [{ id: "pizza", name: "Test Pizza", category: "Classic", description: "Tasty", price: 10, location: "Downtown", vendor: "Test Oven", vendorId: "vendor", status: "approved", availability: "available" }],
      orders: [],
      transactions: []
    },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  try {
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    const menu = await fetch(`${base}/api/menu`);
    assert.equal(menu.status, 200);
    assert.equal((await menu.json()).items.length, 1);
  } finally {
    server.close();
  }
});

test("admin transaction ledger excludes sample records without Stripe references", async () => {
  const admin = { id: "admin", name: "Admin", email: "admin@test.com", passwordHash: "", role: "admin", status: "active" };
  const store = {
    data: {
      users: [admin],
      menuItems: [],
      orders: [],
      transactions: [
        { id: "sample-001", restaurant: "Sample Restaurant", amount: 19, status: "succeeded" },
        { id: "txn-verified", restaurant: "Verified Restaurant", amount: 19, status: "succeeded", stripeSessionId: "cs_test_verified" }
      ]
    },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  try {
    const response = await fetch(`${base}/api/admin/transactions`, {
      headers: { Authorization: `Bearer ${createToken(admin, "test-secret")}` }
    });
    assert.equal(response.status, 200);
    const { transactions } = await response.json();
    assert.deepEqual(transactions.map((entry) => entry.id), ["txn-verified"]);
  } finally {
    server.close();
  }
});

test("legacy password login is disabled when Better Auth is configured", async () => {
  const admin = { id: "admin", name: "Admin", email: "admin@test.com", passwordHash: "", role: "admin", status: "active" };
  const store = {
    data: { users: [admin], menuItems: [], orders: [], transactions: [] },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({
    store,
    tokenSecret: "test-secret",
    auth: { api: { getSession: async () => null } }
  });
  const { server, base } = await listen(app);
  try {
    const response = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: admin.email, password: "password" })
    });
    assert.equal(response.status, 410);
    assert.match((await response.json()).message, /Better Auth/);
  } finally {
    server.close();
  }
});

test("Stripe Checkout creates a vendor subscription session", async () => {
  const vendor = { id: "vendor-1", name: "Little Oven", email: "vendor@test.com", role: "vendor", status: "active", subscriptionPlan: "free" };
  const store = {
    data: { users: [vendor], menuItems: [], orders: [], transactions: [] },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const stripe = new Stripe("sk_test_checkout");
  let checkoutOptions;
  stripe.checkout.sessions.create = async (options) => {
    checkoutOptions = options;
    return { url: "https://checkout.stripe.test/session" };
  };
  const app = await createApp({
    store,
    tokenSecret: "test-secret",
    stripeClient: stripe,
    stripePriceId: "price_premium",
    stripeWebhookSecret: "whsec_webhook_test"
  });
  const { server, base } = await listen(app);
  try {
    const response = await fetch(`${base}/api/vendor/subscription/checkout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${createToken(vendor, "test-secret")}` }
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { url: "https://checkout.stripe.test/session" });
    assert.equal(checkoutOptions.mode, "subscription");
    assert.deepEqual(checkoutOptions.line_items, [{ price: "price_premium", quantity: 1 }]);
    assert.equal(checkoutOptions.client_reference_id, vendor.id);
    assert.equal(checkoutOptions.subscription_data.metadata.vendorId, vendor.id);
    assert.match(checkoutOptions.success_url, /payment\/success\?session_id=/);
  } finally {
    server.close();
  }
});

test("Stripe webhooks verify signatures, activate Premium once, and record payment", async () => {
  const vendor = { id: "vendor-1", name: "Little Oven", email: "vendor@test.com", role: "vendor", status: "active", subscriptionPlan: "free" };
  const store = {
    data: { users: [vendor], menuItems: [], orders: [], transactions: [] },
    persisted: false,
    async persist() { this.persisted = true; },
    nextId(prefix) { return `${prefix}-1`; }
  };
  const stripe = new Stripe("sk_test_webhook");
  const app = await createApp({
    store,
    tokenSecret: "test-secret",
    stripeClient: stripe,
    stripeWebhookSecret: "whsec_webhook_test"
  });
  const { server, base } = await listen(app);
  const event = {
    id: "evt_checkout_completed",
    object: "event",
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: "cs_test_checkout",
        object: "checkout.session",
        mode: "subscription",
        payment_status: "paid",
        client_reference_id: vendor.id,
        metadata: { vendorId: vendor.id },
        customer: "cus_test",
        subscription: "sub_test",
        amount_total: 1900,
        currency: "usd",
        created: Math.floor(Date.now() / 1000)
      }
    },
    livemode: false,
    pending_webhooks: 1,
    type: "checkout.session.completed"
  };
  const payload = JSON.stringify(event);
  const signature = stripeSignature(payload, "whsec_webhook_test");

  try {
    const invalid = await fetch(`${base}/api/stripe/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": "invalid" },
      body: payload
    });
    assert.equal(invalid.status, 400);
    assert.equal(vendor.subscriptionPlan, "free");

    const response = await fetch(`${base}/api/stripe/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": signature },
      body: payload
    });
    assert.equal(response.status, 200);
    assert.equal(vendor.subscriptionPlan, "premium");
    assert.equal(vendor.subscriptionStatus, "active");
    assert.equal(vendor.stripeSubscriptionId, "sub_test");
    assert.equal(store.data.transactions.length, 1);
    assert.equal(store.data.transactions[0].amount, 19);
    assert.equal(store.data.transactions[0].status, "succeeded");
    assert.equal(store.persisted, true);

    const duplicate = await fetch(`${base}/api/stripe/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": signature },
      body: payload
    });
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json()).duplicate, true);
    assert.equal(store.data.transactions.length, 1);

    const deletedEvent = {
      ...event,
      id: "evt_subscription_deleted",
      type: "customer.subscription.deleted",
      data: {
        object: {
          id: "sub_test",
          object: "subscription",
          customer: "cus_test",
          status: "canceled",
          metadata: { vendorId: vendor.id }
        }
      }
    };
    const deletedPayload = JSON.stringify(deletedEvent);
    const deleted = await fetch(`${base}/api/stripe/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": stripeSignature(deletedPayload, "whsec_webhook_test")
      },
      body: deletedPayload
    });
    assert.equal(deleted.status, 200);
    assert.equal(vendor.subscriptionPlan, "free");
    assert.equal(vendor.subscriptionStatus, "canceled");
  } finally {
    server.close();
  }
});

test("authentication rejects invalid credentials", async () => {
  const store = {
    data: { users: [], menuItems: [], orders: [], transactions: [] },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  try {
    const response = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "none@test.com", password: "wrong" }) });
    assert.equal(response.status, 401);
  } finally {
    server.close();
  }
});

test("item reviews include item and restaurant averages", async () => {
  const customer = { id: "customer-1", name: "Customer", email: "customer@test.com", role: "customer", status: "active" };
  const vendor = { id: "vendor-1", name: "Oven", email: "vendor@test.com", role: "vendor", status: "active" };
  const store = {
    data: {
      users: [customer, vendor],
      menuItems: [
        { id: "pizza-a", name: "Pizza A", category: "Classic", description: "Fresh", price: 12, location: "Downtown", vendor: "Oven", vendorId: "vendor-1", status: "approved", availability: "available" },
        { id: "pizza-b", name: "Pizza B", category: "Classic", description: "Fresh", price: 14, location: "Downtown", vendor: "Oven", vendorId: "vendor-1", status: "approved", availability: "available" }
      ],
      orders: [
        { id: "order-a", customerId: "customer-1", vendorId: "vendor-1", itemId: "pizza-a", status: "accepted" },
        { id: "order-b", customerId: "customer-1", vendorId: "vendor-1", itemId: "pizza-b", status: "delivered" }
      ],
      transactions: [],
      reviews: [
        { id: "review-a", itemId: "pizza-a", vendorId: "vendor-1", customerId: "customer-1", customerName: "Customer", rating: 5, comment: "Excellent", createdAt: "2025-11-20T12:00:00.000Z" },
        { id: "review-b", itemId: "pizza-b", vendorId: "vendor-1", customerId: "customer-1", customerName: "Customer", rating: 3, comment: "Good", createdAt: "2025-11-21T12:00:00.000Z" }
      ]
    },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  try {
    const response = await fetch(`${base}/api/reviews/pizza-a`);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.average, 5);
    assert.equal(result.restaurantAverage, 4);
    assert.equal(result.restaurantReviewCount, 2);
  } finally {
    server.close();
  }
});

test("review submissions reject non-text and oversized comments", async () => {
  const customer = { id: "customer-1", name: "Customer", email: "customer@test.com", role: "customer", status: "active" };
  const item = { id: "pizza-a", vendorId: "vendor-1", status: "approved" };
  const store = {
    data: {
      users: [customer],
      menuItems: [item],
      orders: [{ customerId: customer.id, itemId: item.id, status: "accepted" }],
      transactions: [],
      reviews: []
    },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  const token = createToken(customer, "test-secret");
  const submitReview = (comment) => fetch(`${base}/api/reviews/${item.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ rating: 5, comment })
  });
  try {
    const nonTextComment = await submitReview({ unexpected: "object" });
    assert.equal(nonTextComment.status, 400);

    const oversizedComment = await submitReview("x".repeat(1001));
    assert.equal(oversizedComment.status, 400);

    const validComment = await submitReview("  Delicious!  ");
    assert.equal(validComment.status, 201);
    assert.equal((await validComment.json()).review.comment, "Delicious!");
  } finally {
    server.close();
  }
});

test("direct unpaid order submissions are rejected and vendor status updates remain available", async () => {
  const customer = { id: "customer-1", name: "Customer", email: "customer@test.com", role: "customer", status: "active" };
  const vendor = { id: "vendor-1", name: "Oven", email: "vendor@test.com", role: "vendor", status: "active" };
  const store = {
    data: {
      users: [customer, vendor],
      menuItems: [
        { id: "available-pizza", name: "Available Pizza", category: "Classic", description: "Fresh", price: 12, location: "Downtown", vendor: "Oven", vendorId: "vendor-1", status: "approved", availability: "available" },
        { id: "unavailable-pizza", name: "Unavailable Pizza", category: "Classic", description: "Fresh", price: 12, location: "Downtown", vendor: "Oven", vendorId: "vendor-1", status: "approved", availability: "unavailable" }
      ],
      orders: [],
      transactions: []
    },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  const token = createToken(customer, "test-secret");
  const vendorToken = createToken(vendor, "test-secret");
  const postOrder = () => fetch(`${base}/api/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({})
  });
  const updateOrder = (status) => fetch(`${base}/api/orders/ord-1/status`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${vendorToken}` },
    body: JSON.stringify({ status })
  });
  try {
    const response = await postOrder();
    assert.equal(response.status, 409);
    assert.match((await response.json()).message, /checkout option from your bag/);
    assert.equal(store.data.orders.length, 0);

    store.data.orders.push({
      id: "ord-1",
      customerId: customer.id,
      vendorId: vendor.id,
      status: "pending",
      timeline: [{ status: "pending", at: new Date().toISOString() }]
    });

    const accepted = await updateOrder("accepted");
    assert.equal(accepted.status, 200);
    const invalidTransition = await updateOrder("rejected");
    assert.equal(invalidTransition.status, 400);
    const delivered = await updateOrder("delivered");
    assert.equal(delivered.status, 200);
    assert.deepEqual(store.data.orders[0].timeline.map((entry) => entry.status), ["pending", "accepted", "delivered"]);
  } finally {
    server.close();
  }
});

test("customers can place unpaid pending cart orders visible to themselves and admins", async () => {
  const customer = { id: "customer-1", name: "Customer", email: "customer@test.com", role: "customer", status: "active" };
  const otherCustomer = { id: "customer-2", name: "Other Customer", email: "other@test.com", role: "customer", status: "active" };
  const admin = { id: "admin-1", name: "Admin", email: "admin@test.com", role: "admin", status: "active" };
  const vendor = { id: "vendor-1", name: "Oven", email: "vendor@test.com", role: "vendor", status: "active" };
  const secondVendor = { id: "vendor-2", name: "Second Oven", email: "second@test.com", role: "vendor", status: "active" };
  let orderId = 0;
  const store = {
    data: {
      users: [customer, otherCustomer, admin, vendor, secondVendor],
      menuItems: [
        { id: "pizza-a", name: "Pizza A", price: 12, vendor: "Oven", vendorId: vendor.id, status: "approved", availability: "available" },
        { id: "pizza-b", name: "Pizza B", price: 8, vendor: "Second Oven", vendorId: secondVendor.id, status: "approved", availability: "available" },
        { id: "pizza-off", name: "Unavailable Pizza", price: 8, vendor: "Oven", vendorId: vendor.id, status: "approved", availability: "unavailable" }
      ],
      orders: [],
      transactions: []
    },
    persistCount: 0,
    async persist() { this.persistCount += 1; },
    nextId(prefix) { orderId += 1; return `${prefix}-${orderId}`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  const tokenFor = (user) => createToken(user, "test-secret");
  const deliveryDate = new Date(Date.now() + 60 * 60_000).toISOString();
  const placeOrder = (token, items) => fetch(`${base}/api/orders/place`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      items,
      deliveryDate,
      address: "  1 Main Street  ",
      message: "  Ring the bell  "
    })
  });
  const listOrders = (token) => fetch(`${base}/api/orders`, {
    headers: { Authorization: `Bearer ${token}` }
  });

  try {
    const invalidCart = await placeOrder(tokenFor(customer), [
      { itemId: "pizza-a", quantity: 1 },
      { itemId: "pizza-off", quantity: 1 }
    ]);
    assert.equal(invalidCart.status, 404);
    assert.equal(store.data.orders.length, 0);
    assert.equal(store.persistCount, 0);

    const cartItems = [{ itemId: "pizza-a", quantity: 2 }, { itemId: "pizza-b", quantity: 1 }];
    const response = await placeOrder(tokenFor(customer), cartItems);
    assert.equal(response.status, 201);
    const { orders } = await response.json();
    assert.equal(orders.length, 2);
    assert.equal(orders[0].status, "pending");
    assert.equal(orders[0].paymentStatus, "unpaid");
    assert.equal(orders[0].paymentProvider, "pay_later");
    assert.equal(orders[0].totalAmount, 24);
    assert.equal(orders[1].restaurant, "Second Oven");
    assert.equal(orders[1].totalAmount, 8);
    assert.equal(orders[0].address, "1 Main Street");
    assert.equal(orders[0].message, "Ring the bell");
    assert.deepEqual(orders[0].timeline.map((entry) => entry.status), ["pending"]);
    assert.equal(store.persistCount, 1);

    const customerOrders = await listOrders(tokenFor(customer));
    assert.equal((await customerOrders.json()).orders.length, 2);
    const otherCustomerOrders = await listOrders(tokenFor(otherCustomer));
    assert.deepEqual((await otherCustomerOrders.json()).orders, []);
    const adminOrders = await listOrders(tokenFor(admin));
    assert.equal((await adminOrders.json()).orders.length, 2);

    const duplicate = await placeOrder(tokenFor(customer), cartItems);
    assert.equal(duplicate.status, 409);
    assert.equal(store.data.orders.length, 2);
    assert.equal(store.persistCount, 1);
  } finally {
    server.close();
  }
});

test("cart checkout prices server-side items and creates a Stripe payment session", async () => {
  const customer = { id: "customer-1", name: "Customer", email: "customer@test.com", role: "customer", status: "active" };
  const vendor = { id: "vendor-1", name: "Oven", email: "vendor@test.com", role: "vendor", status: "active" };
  let orderId = 0;
  let sessionOptions;
  let stripeCalls = 0;
  const stripe = new Stripe("sk_test_food_checkout");
  stripe.checkout.sessions.create = async (options) => {
    stripeCalls += 1;
    sessionOptions = options;
    return { id: "cs_food_checkout", url: "https://checkout.stripe.test/food" };
  };
  const store = {
    data: {
      users: [customer, vendor],
      menuItems: [
        { id: "pizza-a", name: "Pizza A", price: 12, vendor: "Oven", vendorId: vendor.id, status: "approved", availability: "available" },
        { id: "pizza-b", name: "Pizza B", price: 8, vendor: "Oven", vendorId: vendor.id, status: "approved", availability: "available" },
        { id: "pizza-off", name: "Unavailable Pizza", price: 10, vendor: "Oven", vendorId: vendor.id, status: "approved", availability: "unavailable" }
      ],
      orders: [],
      transactions: []
    },
    persistCount: 0,
    async persist() { this.persistCount += 1; },
    nextId(prefix) { orderId += 1; return `${prefix}-${orderId}`; }
  };
  const app = await createApp({
    store,
    tokenSecret: "test-secret",
    stripeClient: stripe,
    stripeWebhookSecret: "whsec_food_test"
  });
  const { server, base } = await listen(app);
  const token = createToken(customer, "test-secret");
  const deliveryDate = new Date(Date.now() + 60 * 60_000).toISOString();
  const checkout = (items, overrides = {}) => fetch(`${base}/api/orders/checkout`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      items,
      deliveryDate,
      address: "1 Main Street",
      ...overrides
    })
  });
  try {
    const past = await checkout([{ itemId: "pizza-a", quantity: 1 }], {
      deliveryDate: new Date(Date.now() - 60_000).toISOString()
    });
    assert.equal(past.status, 400);

    const noAddress = await checkout([{ itemId: "pizza-a", quantity: 1 }], { address: " " });
    assert.equal(noAddress.status, 400);

    const invalidQuantity = await checkout([{ itemId: "pizza-a", quantity: 0 }]);
    assert.equal(invalidQuantity.status, 400);

    const unavailable = await checkout([
      { itemId: "pizza-a", quantity: 2 },
      { itemId: "pizza-off", quantity: 1 }
    ]);
    assert.equal(unavailable.status, 404);
    assert.equal(store.data.pendingOrderCheckouts.length, 0);
    assert.equal(store.persistCount, 0);

    const response = await checkout([
      { itemId: "pizza-a", quantity: 2 },
      { itemId: "pizza-b", quantity: 3 }
    ]);
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { url: "https://checkout.stripe.test/food" });
    assert.deepEqual(sessionOptions.line_items.map((line) => [line.price_data.unit_amount, line.quantity]), [
      [1200, 2],
      [800, 3]
    ]);
    assert.equal(sessionOptions.mode, "payment");
    assert.deepEqual(sessionOptions.allowed_payment_method_types, ["card"]);
    assert.equal(sessionOptions.metadata.customerId, customer.id);
    assert.match(sessionOptions.success_url, /type=order/);
    assert.equal(store.data.orders.length, 0);
    assert.equal(store.data.pendingOrderCheckouts[0].amountTotalCents, 4800);
    assert.equal(store.data.pendingOrderCheckouts[0].status, "pending");
    assert.equal(store.persistCount, 2);
    const retry = await checkout([
      { itemId: "pizza-a", quantity: 2 },
      { itemId: "pizza-b", quantity: 3 }
    ]);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { url: "https://checkout.stripe.test/food" });
    assert.equal(stripeCalls, 1);
    assert.equal(store.persistCount, 2);

    const status = await fetch(`${base}/api/orders/checkout/cs_food_checkout/status`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).status, "pending");
  } finally {
    server.close();
  }
});

test("verified Stripe order payments create orders once and expose customer payment status", async () => {
  const customer = { id: "customer-1", name: "Customer", email: "customer@test.com", role: "customer", status: "active" };
  const store = {
    data: {
      users: [customer],
      menuItems: [],
      orders: [],
      transactions: [],
      pendingOrderCheckouts: [{
        id: "checkout-1",
        customerId: customer.id,
        customerName: customer.name,
        items: [{ itemId: "pizza-a", itemName: "Pizza A", restaurant: "Oven", vendorId: "vendor-1", quantity: 2, unitAmount: 1200 }],
        amountTotalCents: 2400,
        currency: "usd",
        deliveryDate: new Date(Date.now() + 60 * 60_000).toISOString(),
        address: "1 Main Street",
        message: "",
        status: "pending",
        stripeSessionId: "cs_order_payment",
        orderIds: []
      }]
    },
    persistCount: 0,
    async persist() { this.persistCount += 1; },
    nextId(prefix) { return `${prefix}-${this.data.orders.length + 1}`; }
  };
  const stripe = new Stripe("sk_test_food_webhook");
  const app = await createApp({
    store,
    tokenSecret: "test-secret",
    stripeClient: stripe,
    stripeWebhookSecret: "whsec_food_test"
  });
  const { server, base } = await listen(app);
  const token = createToken(customer, "test-secret");
  const event = {
    id: "evt_order_payment",
    object: "event",
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: "cs_order_payment",
        object: "checkout.session",
        mode: "payment",
        payment_status: "paid",
        amount_total: 2400,
        currency: "usd",
        client_reference_id: "checkout-1",
        metadata: { checkoutId: "checkout-1", customerId: customer.id }
      }
    },
    livemode: false,
    pending_webhooks: 1,
    type: "checkout.session.completed"
  };
  const sendWebhook = (paymentEvent) => {
    const payload = JSON.stringify(paymentEvent);
    return fetch(`${base}/api/stripe/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": stripeSignature(payload, "whsec_food_test")
      },
      body: payload
    });
  };

  try {
    const response = await sendWebhook(event);
    assert.equal(response.status, 200);
    assert.equal(store.data.orders.length, 1);
    assert.equal(store.data.orders[0].quantity, 2);
    assert.equal(store.data.orders[0].totalAmount, 24);
    assert.equal(store.data.orders[0].paymentStatus, "paid");
    assert.equal(store.data.pendingOrderCheckouts[0].status, "paid");

    const distinctEvent = await sendWebhook({ ...event, id: "evt_order_payment_duplicate_session" });
    assert.equal(distinctEvent.status, 200);
    assert.equal(store.data.orders.length, 1);

    const status = await fetch(`${base}/api/orders/checkout/cs_order_payment/status`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), {
      status: "paid",
      orderIds: ["ord-1"],
      items: [{ itemId: "pizza-a", quantity: 2 }]
    });
  } finally {
    server.close();
  }
});

test("unknown expired payment sessions are acknowledged without creating orders", async () => {
  const stripe = new Stripe("sk_test_expired_checkout");
  const store = {
    data: { users: [], menuItems: [], orders: [], transactions: [], pendingOrderCheckouts: [] },
    persistCount: 0,
    async persist() { this.persistCount += 1; },
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({
    store,
    tokenSecret: "test-secret",
    stripeClient: stripe,
    stripeWebhookSecret: "whsec_expired_test"
  });
  const { server, base } = await listen(app);
  const event = {
    id: "evt_untracked_expired_checkout",
    object: "event",
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: "cs_untracked_expired",
        object: "checkout.session",
        mode: "payment",
        status: "expired",
        client_reference_id: "missing-checkout",
        metadata: {}
      }
    },
    livemode: false,
    pending_webhooks: 1,
    type: "checkout.session.expired"
  };
  const payload = JSON.stringify(event);
  try {
    const response = await fetch(`${base}/api/stripe/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": stripeSignature(payload, "whsec_expired_test")
      },
      body: payload
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true });
    assert.equal(store.data.orders.length, 0);
    assert.deepEqual(store.data.processedStripeEvents, [event.id]);
  } finally {
    server.close();
  }
});

test("vendor menu submissions are validated and remain hidden until approval", async () => {
  const vendor = { id: "vendor-1", name: "Vendor Contact", businessName: "Vendorian Pizzala", email: "vendor@test.com", role: "vendor", status: "active", subscriptionPlan: "free" };
  const store = {
    data: { users: [vendor], menuItems: [], orders: [], transactions: [] },
    persisted: false,
    async persist() { this.persisted = true; },
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  const token = createToken(vendor, "test-secret");
  const submit = (body) => fetch(`${base}/api/vendor/menu`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body)
  });
  try {
    const invalid = await submit({ name: "  ", category: "Classic", description: "Fresh", price: 12, location: "Downtown" });
    assert.equal(invalid.status, 400);

    const response = await submit({ name: "  Garden Slice  ", category: "Veggie", description: "  Fresh basil  ", price: "14.50", location: " Downtown " });
    assert.equal(response.status, 201);
    const { item } = await response.json();
    assert.equal(item.name, "Garden Slice");
    assert.equal(item.description, "Fresh basil");
    assert.equal(item.location, "Downtown");
    assert.equal(item.vendor, "Vendorian Pizzala");
    assert.equal(item.status, "pending");
    assert.equal(item.availability, "unavailable");
    assert.ok(Number.isFinite(Date.parse(item.createdAt)));
    assert.equal(store.persisted, true);

    const menu = await fetch(`${base}/api/menu`);
    assert.deepEqual((await menu.json()).items, []);
  } finally {
    server.close();
  }
});

test("existing menu items use the vendor's current restaurant name in public results and search", async () => {
  const vendor = {
    id: "vendor-1",
    name: "Vendor Contact",
    businessName: "Little Oven Pizzeria",
    email: "vendor@test.com",
    role: "vendor",
    status: "active"
  };
  const item = {
    id: "menu-1",
    name: "Naga Burger",
    category: "Veggie",
    description: "Spicy burger",
    price: 20,
    vendor: "Little Oven Pizzeria",
    vendorId: vendor.id,
    status: "approved",
    availability: "available"
  };
  const store = {
    data: { users: [vendor], menuItems: [item], orders: [], transactions: [] },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${createToken(vendor, "test-secret")}`
  };
  try {
    const update = await fetch(`${base}/api/auth/profile`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ businessName: "Vendorian Pizzala" })
    });
    assert.equal(update.status, 200);
    assert.equal(item.vendor, "Vendorian Pizzala");

    const menu = await fetch(`${base}/api/menu?query=Vendorian%20Pizzala`);
    const { items } = await menu.json();
    assert.equal(items.length, 1);
    assert.equal(items[0].vendor, "Vendorian Pizzala");

    const detail = await fetch(`${base}/api/menu/menu-1`);
    assert.equal((await detail.json()).item.vendor, "Vendorian Pizzala");
  } finally {
    server.close();
  }
});

test("Mongo-backed menu updates remain visible across server instances", async () => {
  const vendor = {
    id: "vendor-1",
    name: "Vendor Contact",
    businessName: "Vendorian Pizzala",
    email: "vendor@test.com",
    role: "vendor",
    status: "active",
    subscriptionPlan: "free"
  };
  const admin = { id: "admin-1", name: "Admin", email: "admin@test.com", role: "admin", status: "active" };
  let document = {
    _id: "main",
    data: { users: [vendor, admin], menuItems: [], orders: [], transactions: [] }
  };
  const database = {
    collection(name) {
      assert.equal(name, "pizzaHubAppState");
      return {
        async findOne() { return structuredClone(document); },
        async insertOne(value) { document = structuredClone(value); },
        async updateOne(filter, update) {
          document = { _id: filter._id, ...structuredClone(update.$set) };
        }
      };
    }
  };
  const vendorStore = await createStore(database);
  const adminStore = await createStore(database);
  const vendorApp = await createApp({ store: vendorStore, tokenSecret: "test-secret" });
  const adminApp = await createApp({ store: adminStore, tokenSecret: "test-secret" });
  const vendorServer = await listen(vendorApp);
  const adminServer = await listen(adminApp);
  const vendorHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${createToken(vendor, "test-secret")}`
  };
  const adminHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${createToken(admin, "test-secret")}`
  };

  try {
    const submitted = await fetch(`${vendorServer.base}/api/vendor/menu`, {
      method: "POST",
      headers: vendorHeaders,
      body: JSON.stringify({
        name: "Aguner Pizzs",
        category: "Classic",
        description: "Test listing",
        price: 15,
        location: "Dhaka",
        image: "https://example.com/aguner-pizzs.jpg"
      })
    });
    assert.equal(submitted.status, 201);
    const { item } = await submitted.json();

    const reviewQueue = await fetch(`${adminServer.base}/api/admin/menu`, { headers: adminHeaders });
    assert.ok((await reviewQueue.json()).items.some((entry) => entry.id === item.id));

    const approval = await fetch(`${adminServer.base}/api/admin/menu/${item.id}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ status: "approved" })
    });
    assert.equal(approval.status, 200);
    assert.equal((await approval.json()).item.availability, "available");

    const publicMenu = await fetch(`${vendorServer.base}/api/menu?query=Aguner%20Pizzs`);
    const { items } = await publicMenu.json();
    assert.equal(items.length, 1);
    assert.equal(items[0].vendor, "Vendorian Pizzala");
  } finally {
    vendorServer.server.close();
    adminServer.server.close();
  }
});

test("vendor menu updates reject invalid fields without mutating the item", async () => {
  const vendor = { id: "vendor-1", name: "Little Oven", email: "vendor@test.com", role: "vendor", status: "active", subscriptionPlan: "premium" };
  const item = {
    id: "pizza-1",
    vendorId: vendor.id,
    name: "Garden Slice",
    category: "Veggie",
    description: "Fresh basil",
    price: 14.5,
    location: "Downtown",
    image: "",
    status: "approved",
    availability: "available"
  };
  const store = {
    data: { users: [vendor], menuItems: [item], orders: [], transactions: [] },
    persistCount: 0,
    async persist() { this.persistCount += 1; },
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  const token = createToken(vendor, "test-secret");
  const updateItem = (payload) => fetch(`${base}/api/vendor/menu/${item.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload)
  });
  try {
    const invalidPrice = await updateItem({ name: "Changed", price: "not-money" });
    assert.equal(invalidPrice.status, 400);
    assert.equal(item.name, "Garden Slice");
    assert.equal(item.price, 14.5);

    const invalidDescription = await updateItem({ description: { text: "Fresh" } });
    assert.equal(invalidDescription.status, 400);
    assert.equal(item.description, "Fresh basil");

    const validUpdate = await updateItem({ name: "  New Garden Slice  ", price: "12.50" });
    assert.equal(validUpdate.status, 200);
    assert.equal(item.name, "New Garden Slice");
    assert.equal(item.price, 12.5);
    assert.equal(store.persistCount, 1);
  } finally {
    server.close();
  }
});

test("free-plan menu limits are enforced when items become available", async () => {
  const vendor = { id: "vendor-1", name: "Little Oven", email: "vendor@test.com", role: "vendor", status: "active", subscriptionPlan: "free" };
  const admin = { id: "admin-1", name: "Admin", email: "admin@test.com", role: "admin", status: "active" };
  const menuItems = [1, 2, 3].map((number) => ({
    id: `active-${number}`,
    name: `Active ${number}`,
    vendorId: vendor.id,
    status: "approved",
    availability: "available"
  }));
  menuItems.push({ id: "pending-1", name: "Pending Pizza", vendorId: vendor.id, status: "pending", availability: "unavailable" });
  const store = {
    data: { users: [vendor, admin], menuItems, orders: [], transactions: [] },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  const vendorToken = createToken(vendor, "test-secret");
  const adminToken = createToken(admin, "test-secret");
  const updateAvailability = (itemId, availability) => fetch(`${base}/api/vendor/menu/${itemId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${vendorToken}` },
    body: JSON.stringify({ availability })
  });
  try {
    const approval = await fetch(`${base}/api/admin/menu/pending-1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ status: "approved" })
    });
    assert.equal(approval.status, 200);
    assert.equal((await approval.json()).item.availability, "unavailable");

    const overLimit = await updateAvailability("pending-1", "available");
    assert.equal(overLimit.status, 402);

    const pauseItem = await updateAvailability("active-3", "unavailable");
    assert.equal(pauseItem.status, 200);
    const activate = await updateAvailability("pending-1", "available");
    assert.equal(activate.status, 200);
    assert.equal((await activate.json()).item.availability, "available");
  } finally {
    server.close();
  }
});

test("admin user status controls cannot block the acting admin", async () => {
  const admin = { id: "admin-1", name: "Admin", email: "admin@test.com", role: "admin", status: "active" };
  const customer = { id: "customer-1", name: "Customer", email: "customer@test.com", role: "customer", status: "active" };
  const store = {
    data: { users: [admin, customer], menuItems: [], orders: [], transactions: [] },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  const token = createToken(admin, "test-secret");
  const setStatus = (id, status) => fetch(`${base}/api/admin/users/${id}/status`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ status })
  });
  try {
    const selfBlock = await setStatus(admin.id, "blocked");
    assert.equal(selfBlock.status, 400);
    assert.equal(admin.status, "active");

    const blockCustomer = await setStatus(customer.id, "blocked");
    assert.equal(blockCustomer.status, 200);
    assert.equal(customer.status, "blocked");
  } finally {
    server.close();
  }
});

test("file-backed auth supports registration and sign-in when Better Auth is disabled", async () => {
  const store = {
    data: { users: [], menuItems: [], orders: [], transactions: [] },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  try {
    const providers = await fetch(`${base}/api/auth/providers`);
    assert.deepEqual(await providers.json(), { betterAuth: false, google: false });

    const registration = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Test Vendor", email: "vendor@test.com", password: "secret123", role: "vendor" })
    });
    assert.equal(registration.status, 201);
    const registered = await registration.json();
    assert.equal(registered.user.role, "vendor");

    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "vendor@test.com", password: "secret123" })
    });
    assert.equal(login.status, 200);
    const loggedIn = await login.json();
    const profile = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${loggedIn.token}` }
    });
    assert.equal(profile.status, 200);
    assert.equal((await profile.json()).user.email, "vendor@test.com");
  } finally {
    server.close();
  }
});

test("Better Auth sessions authenticate API requests and are mirrored into app state", async () => {
  const googleImage = "https://lh3.googleusercontent.com/test-avatar";
  const store = {
    data: {
      users: [{ id: "better-auth-user", name: "New Customer", email: "customer@test.com", role: "customer", status: "active" }],
      menuItems: [],
      orders: [],
      transactions: []
    },
    persisted: false,
    async persist() { this.persisted = true; },
    nextId(prefix) { return `${prefix}-1`; }
  };
  const auth = {
    handler: async () => new Response(null, { status: 404 }),
    api: {
      async getSession() {
        return {
          user: {
            id: "better-auth-user",
            name: "New Customer",
            email: "customer@test.com",
            role: "customer",
            image: googleImage,
            createdAt: new Date("2025-01-01T00:00:00.000Z")
          }
        };
      }
    }
  };
  const app = await createApp({ store, auth, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  try {
    const response = await fetch(`${base}/api/auth/me`);
    assert.equal(response.status, 200);
    const { user } = await response.json();
    assert.equal(user.id, "better-auth-user");
    assert.equal(user.image, googleImage);
    assert.equal(store.data.users[0].role, "customer");
    assert.equal(store.data.users[0].image, googleImage);
    assert.equal(store.persisted, true);
  } finally {
    server.close();
  }
});

test("customers can save, list, and remove approved menu favorites", async () => {
  const customer = { id: "customer-1", name: "Customer", email: "customer@test.com", role: "customer", status: "active" };
  const store = {
    data: {
      users: [customer],
      menuItems: [
        { id: "approved-pizza", name: "Approved Pizza", status: "approved" },
        { id: "pending-pizza", name: "Pending Pizza", status: "pending" }
      ],
      orders: [],
      transactions: []
    },
    async persist() {},
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  const headers = { Authorization: `Bearer ${createToken(customer, "test-secret")}` };
  try {
    const saved = await fetch(`${base}/api/favorites/approved-pizza`, { method: "POST", headers });
    assert.equal(saved.status, 201);

    const duplicate = await fetch(`${base}/api/favorites/approved-pizza`, { method: "POST", headers });
    assert.equal(duplicate.status, 201);
    assert.equal(store.data.favorites.length, 1);

    const pending = await fetch(`${base}/api/favorites/pending-pizza`, { method: "POST", headers });
    assert.equal(pending.status, 404);

    const listing = await fetch(`${base}/api/favorites`, { headers });
    assert.deepEqual((await listing.json()).items.map((item) => item.id), ["approved-pizza"]);

    const removed = await fetch(`${base}/api/favorites/approved-pizza`, { method: "DELETE", headers });
    assert.equal(removed.status, 200);
    assert.deepEqual((await (await fetch(`${base}/api/favorites`, { headers })).json()).items, []);
  } finally {
    server.close();
  }
});

test("profile updates reject invalid fields without partially changing the user", async () => {
  const customer = { id: "customer-1", name: "Customer", email: "customer@test.com", role: "customer", status: "active", businessName: "Original" };
  const store = {
    data: { users: [customer], menuItems: [], orders: [], transactions: [] },
    persistCount: 0,
    async persist() { this.persistCount += 1; },
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  const token = createToken(customer, "test-secret");
  const updateProfile = (payload) => fetch(`${base}/api/auth/profile`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload)
  });
  try {
    const invalidName = await updateProfile({ name: { value: "Changed" }, businessName: "Changed" });
    assert.equal(invalidName.status, 400);
    assert.equal(customer.businessName, "Original");

    const blankName = await updateProfile({ name: "   " });
    assert.equal(blankName.status, 400);

    const longImage = await updateProfile({ image: `https://example.com/${"x".repeat(2048)}` });
    assert.equal(longImage.status, 400);
    assert.equal(store.persistCount, 0);

    const validName = await updateProfile({ name: "  Jamie  " });
    assert.equal(validName.status, 200);
    assert.equal(customer.name, "Jamie");
    assert.equal(store.persistCount, 1);
  } finally {
    server.close();
  }
});

test("configured JWT lifetime is applied to demo tokens", () => {
  const before = Date.now();
  const token = createToken({ id: "user-1", role: "customer" }, "test-secret", "30m");
  const claims = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8"));
  assert.ok(claims.exp >= before + 30 * 60 * 1000);
  assert.ok(claims.exp <= Date.now() + 30 * 60 * 1000);
  assert.equal(verifyToken(token, "test-secret").sub, "user-1");
  assert.throws(() => parseTokenLifetime("zero"), /JWT_EXPIRES_IN/);
});

test("registration rejects malformed or whitespace-only identity fields", async () => {
  const store = {
    data: { users: [], menuItems: [], orders: [], transactions: [] },
    persistCount: 0,
    async persist() { this.persistCount += 1; },
    nextId(prefix) { return `${prefix}-1`; }
  };
  const app = await createApp({ store, tokenSecret: "test-secret" });
  const { server, base } = await listen(app);
  const register = (payload) => fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  try {
    const blankName = await register({ name: "   ", email: "customer@test.com", password: "secret123" });
    assert.equal(blankName.status, 400);

    const invalidEmail = await register({ name: "Customer", email: "not-an-email", password: "secret123" });
    assert.equal(invalidEmail.status, 400);

    const nonTextName = await register({ name: { value: "Customer" }, email: "customer@test.com", password: "secret123" });
    assert.equal(nonTextName.status, 400);

    const oversizedPassword = await register({ name: "Customer", email: "customer@test.com", password: "x".repeat(129) });
    assert.equal(oversizedPassword.status, 400);
    assert.equal(store.data.users.length, 0);
    assert.equal(store.persistCount, 0);
  } finally {
    server.close();
  }
});

test("Mongo-backed store persists its state document", async () => {
  let document = null;
  const database = {
    collection(name) {
      assert.equal(name, "pizzaHubAppState");
      return {
        async findOne() { return document; },
        async insertOne(value) { document = value; },
        async updateOne(filter, update) { document = { _id: filter._id, ...update.$set }; }
      };
    }
  };

  const store = await createStore(database);
  store.data.users.push({ id: "new-user" });
  await store.persist();

  assert.equal(document._id, "main");
  assert.equal(document.data.users.at(-1).id, "new-user");
});

test("profile image upload validates, stores the hosted URL, and reports ImgBB failures", async (t) => {
  const vendor = { id: "vendor-1", name: "Vendor", email: "vendor@test.com", role: "vendor", status: "active", passwordHash: "" };
  const store = {
    data: { users: [vendor], menuItems: [], orders: [], transactions: [] },
    persisted: false,
    async persist() { this.persisted = true; },
    nextId(prefix) { return `${prefix}-1`; }
  };
  let uploadedFile;
  let uploadFailure;
  t.mock.method(console, "error", () => {});
  const app = await createApp({
    store,
    tokenSecret: "test-secret",
    imgbbApiKey: "test-api-key",
    async imageUploader(file, apiKey) {
      assert.equal(apiKey, "test-api-key");
      uploadedFile = file;
      if (uploadFailure) throw uploadFailure;
      return "https://i.ibb.co/test/profile.png";
    }
  });
  const { server, base } = await listen(app);
  try {
    const token = createToken(vendor, "test-secret");
    const image = new FormData();
    const pngSignature = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    image.append("image", new Blob([pngSignature], { type: "image/png" }), "profile.png");
    const response = await fetch(`${base}/api/vendor/profile/image`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: image
    });

    assert.equal(response.status, 201);
    assert.equal((await response.json()).image, "https://i.ibb.co/test/profile.png");
    assert.equal(uploadedFile.mimetype, "image/png");
    assert.equal(uploadedFile.originalname, "profile.png");
    assert.equal(vendor.image, "https://i.ibb.co/test/profile.png");
    assert.equal(store.persisted, true);

    const invalidFile = new FormData();
    invalidFile.append("image", new Blob(["not an image"], { type: "text/plain" }), "notes.txt");
    const invalidResponse = await fetch(`${base}/api/vendor/profile/image`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: invalidFile
    });
    assert.equal(invalidResponse.status, 415);

    uploadFailure = new Error("ImgBB rejected the image upload: Invalid API key");
    const failedImage = new FormData();
    failedImage.append("image", new Blob([pngSignature], { type: "image/png" }), "profile.png");
    const failedResponse = await fetch(`${base}/api/vendor/profile/image`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: failedImage
    });
    assert.equal(failedResponse.status, 502);
    assert.equal((await failedResponse.json()).message, "ImgBB rejected the image upload: Invalid API key");
  } finally {
    server.close();
  }
});

test("ImgBB helper sends multipart data and returns the hosted URL", async (t) => {
  let rejectUpload = false;
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const endpoint = new URL(input);
    assert.equal(endpoint.origin, "https://api.imgbb.com");
    assert.equal(endpoint.pathname, "/1/upload");
    assert.equal(endpoint.searchParams.get("key"), "test-api-key");
    assert.ok(options.body instanceof FormData);
    assert.equal(options.body.get("image").type, "image/png");
    assert.equal(options.body.get("image").name, "pizza.png");
    if (rejectUpload) {
      return new Response(JSON.stringify({
        success: false,
        error: { message: "Invalid API key" }
      }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      success: true,
      data: { display_url: "https://i.ibb.co/test/profile.png" }
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const image = await uploadImageToImgBB({
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    mimetype: "image/png",
    originalname: "pizza.png"
  }, "test-api-key");

  assert.equal(image, "https://i.ibb.co/test/profile.png");
  rejectUpload = true;
  await assert.rejects(
    uploadImageToImgBB({
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      mimetype: "image/png",
      originalname: "pizza.png"
    }, "test-api-key"),
    /ImgBB rejected the image upload: Invalid API key/
  );
  assert.equal(isSupportedImage({
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    mimetype: "image/png"
  }), true);
  assert.equal(isSupportedImage({
    buffer: Buffer.from("not actually an image"),
    mimetype: "image/png"
  }), false);
});
