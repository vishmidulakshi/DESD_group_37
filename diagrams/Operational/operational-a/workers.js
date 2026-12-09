// Job workers for Operational BPMN A "Checkout and Order Preparation" (Group 37, Wishmi).
// AI-assisted draft (Claude), reviewed, tested and understood by Wishmi.
// Credentials come from a local .env file (never committed). Run with: node --env-file=.env workers.js
const { Camunda8 } = require('@camunda8/sdk')

const camunda = new Camunda8()
const zeebe = camunda.getZeebeGrpcApiClient()

// ---- Simulated data stores (strategic model: "Product & Stock Data") ----
const STOCK = { apples: 20, carrots: 0, eggs: 12, honey: 5 }
const PRODUCER_OF = { apples: 'Green Farm', carrots: 'Green Farm', eggs: 'Hillside Eggs', honey: 'Bee Co' }
const PRICE = { apples: 2.5, carrots: 1.2, eggs: 3.0, honey: 6.0 }

// Helper: turn the basket text ("eggs, apples") into a clean list of items.
const parseItems = (text) =>
  String(text || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)

// 1. "Check stock for all items" -> sets stockAvailable for the gateway "All items in stock?".
zeebe.createWorker({
  taskType: 'g37-check-stock',
  taskHandler: async (job) => {
    const items = parseItems(job.variables.basketSummary)
    const outOfStock = items.filter(i => i in STOCK && STOCK[i] === 0)
    console.log('check-stock:', { items, outOfStock })
    return job.complete({ stockAvailable: outOfStock.length === 0, outOfStock })
  },
})

// 2. "Identify producers in the order" -> list of distinct producers for the basket items.
zeebe.createWorker({
  taskType: 'g37-identify-producers',
  taskHandler: async (job) => {
    const items = parseItems(job.variables.basketSummary)
    const producers = [...new Set(items.map(i => PRODUCER_OF[i] || 'Other Producer'))]
    console.log('find-producers:', { items, producers })
    return job.complete({ producers })
  },
})

// 3. "Notify customer: items unavailable" -> simulated notification (exception flow).
zeebe.createWorker({
  taskType: 'g37-notify-items-unavailable',
  taskHandler: async (job) => {
    console.log('notify-no-stock: customer told these items are unavailable:', job.variables.outOfStock)
    return job.complete({ customerNotified: true })
  },
})

// 4. "Arrange home delivery" -> BPMN error DELIVERY_NOT_AVAILABLE if no address (caught by the boundary event).
zeebe.createWorker({
  taskType: 'g37-arrange-home-delivery',
  taskHandler: async (job) => {
    const address = String(job.variables.deliveryAddress || '').trim()
    console.log('home-delivery:', { address })
    if (!address) return job.error('DELIVERY_NOT_AVAILABLE', 'No delivery address given')
    return job.complete({ deliveryArranged: true })
  },
})

// 5. "Notify customer: delivery not available" -> simulated notification (exception flow).
zeebe.createWorker({
  taskType: 'g37-notify-delivery-unavailable',
  taskHandler: async (job) => {
    console.log('notify-no-delivery: customer told delivery is not available')
    return job.complete({ customerNotified: true })
  },
})

// 6. "Arrange collection from each producer" -> creates orderId (used as message correlation key),
// then simulates each producer confirming the collection slot by publishing the message.
// IMPORTANT: the message name below must match the "Collection confirmed" message in the Modeler.
zeebe.createWorker({
  taskType: 'g37-arrange-collection',
  taskHandler: async (job) => {
    const orderId = job.variables.orderId || 'ORD-' + Date.now()
    const producers = job.variables.producers || []
    console.log('collection:', { orderId, producers })
    // timeToLive buffers the message in case the process has not reached the catch event yet.
    await zeebe.publishMessage({
      name: 'Collection confirmed',
      correlationKey: orderId,
      timeToLive: 120000,
      variables: { collectionConfirmed: true },
    })
    return job.complete({ orderId, collectionArranged: true })
  },
})

// 7. "Create marketplace order" -> order id, status and total from the basket.
zeebe.createWorker({
  taskType: 'g37-create-marketplace-order',
  taskHandler: async (job) => {
    const items = parseItems(job.variables.basketSummary)
    const orderId = job.variables.orderId || 'ORD-' + Date.now()
    const orderTotal = Number(items.reduce((sum, i) => sum + (PRICE[i] || 0), 0).toFixed(2))
    console.log('create-order:', { orderId, items, orderTotal })
    return job.complete({ orderId, orderTotal, orderStatus: 'CREATED' })
  },
})

// 8. "Split order by producer" -> one sub-order per producer (input for Payment, Operational B).
zeebe.createWorker({
  taskType: 'g37-split-order',
  taskHandler: async (job) => {
    const items = parseItems(job.variables.basketSummary)
    const byProducer = {}
    for (const i of items) {
      const p = PRODUCER_OF[i] || 'Other Producer'
      byProducer[p] = (byProducer[p] || 0) + (PRICE[i] || 0)
    }
    const producerOrders = Object.entries(byProducer).map(([producer, amount]) => ({ producer, amount: Math.round(amount * 100) / 100 }))
    console.log('split-order:', producerOrders)
    return job.complete({ producerOrders })
  },
})

console.log('Workers running: check-stock, find-producers, notify-no-stock, home-delivery, notify-no-delivery, collection, create-order, split-order. Press Ctrl+C to stop.')
