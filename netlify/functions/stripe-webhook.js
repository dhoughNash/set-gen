const Stripe = require('stripe');

// client_reference_id comes from the checkout link, so it is untrusted. It must be a real
// UUID before it is used in a database URL.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

// Only Set Gen's own prices count here ($3.99/mo and $39.99/yr;
// the retired $29.99/yr price stays listed).
const SET_GEN_PRICES = new Set([
  'price_1U2GNxRru8MEHEIAbh36WqnR',
  'price_1U2GOiRru8MEHEIAWs9AcQr6', // retired $29.99/yr
  'price_1Uj7XORru8MEHEIApe2YcXHs', // $39.99/yr
]);
const isSetGenSub = sub => (sub.items?.data || []).some(i => SET_GEN_PRICES.has(i.price?.id));

// Throws when the update fails, so the handler can tell Stripe to try again.
async function patchSubscription(filter, fields, { mustMatch = false } = {}) {
  const res = await fetch(`${process.env.SUPABASE_URL}/rest/v1/subscriptions?${filter}`, {
    method: 'PATCH',
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      'Content-Profile': 'setgen',
      'Accept-Profile': 'setgen',
      Prefer: 'return=representation',
    },
    body: JSON.stringify({ ...fields, updated_at: new Date().toISOString() }),
  });
  if (!res.ok) {
    throw new Error(`Supabase update failed: ${res.status} ${await res.text()}`);
  }
  if (mustMatch && !(await res.json()).length) {
    throw new Error(`Supabase update matched no subscription row (${filter})`);
  }
}

async function applyEvent(stripeEvent) {
  switch (stripeEvent.type) {
    case 'checkout.session.completed': {
      const session = stripeEvent.data.object;
      const userId = session.client_reference_id;
      const customerId = session.customer;
      if (!userId || !UUID_RE.test(userId)) break;
      const items = await stripe.checkout.sessions.listLineItems(session.id, { limit: 10 });
      if (!items.data.some(i => SET_GEN_PRICES.has(i.price?.id))) break;
      await patchSubscription(`user_id=eq.${userId}`, {
        status: 'active',
        stripe_customer_id: customerId,
      }, { mustMatch: true });
      break;
    }

    case 'customer.subscription.updated': {
      const sub = stripeEvent.data.object;
      if (!isSetGenSub(sub)) break;
      let status = 'free';
      if (['active', 'trialing'].includes(sub.status)) status = 'active';
      else if (['past_due', 'unpaid'].includes(sub.status)) status = 'past_due';
      else if (['canceled', 'incomplete_expired'].includes(sub.status)) status = 'cancelled';
      await patchSubscription(`stripe_customer_id=eq.${encodeURIComponent(sub.customer)}`, { status });
      break;
    }

    case 'customer.subscription.deleted': {
      const sub = stripeEvent.data.object;
      if (!isSetGenSub(sub)) break;
      await patchSubscription(`stripe_customer_id=eq.${encodeURIComponent(sub.customer)}`, { status: 'cancelled' });
      break;
    }

    default:
      break;
  }
}

exports.handler = async function (event) {
  const signature = event.headers['stripe-signature'];
  const rawBody = event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body;

  let stripeEvent;
  try {
    stripeEvent = stripe.webhooks.constructEvent(rawBody, signature, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return { statusCode: 400, body: `Webhook Error: ${err.message}` };
  }

  try {
    await applyEvent(stripeEvent);
  } catch (err) {
    // A non-200 reply makes Stripe retry the event later.
    console.error('Webhook processing failed:', err.message);
    return { statusCode: 500, body: 'Processing failed' };
  }

  return { statusCode: 200, body: 'OK' };
};
