// Job workers for Operational BPMN B "Payment and Outcome" (Group 37, Nacer).
// Run with: node --env-file=.env workers-b.js

const { Camunda8 } = require('@camunda8/sdk')

const camunda = new Camunda8()
const zeebe = camunda.getZeebeGrpcApiClient()
const Stripe = require('stripe')
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)
const STOCK = { apples: 20, carrots: 0, eggs: 12, honey: 5 }
const PRODUCER_ACCOUNTS = {
  'Apple Farm': 'acct_1UiPFzBaJa49dNlr',
  'Bristol Bakery': 'acct_1UiPFzBaJa49dNlr',
}
const fs = require('fs')

// How long a published message waits on the broker if the receiving process isn't listening yet
const MESSAGE_TTL_MS = 10 * 60 * 1000

zeebe.createWorker({
  taskType: 'g37-calculate-order-amounts',
  taskHandler: async (job) => {
    console.log('calculate-order-amounts received:', job.variables)

    const producerOrders = job.variables.producerOrders

    if (!Array.isArray(producerOrders) || producerOrders.length === 0) {
      return job.fail({ errorMessage: 'No producerOrders list on this order', retries: 0 })
    }

    let orderTotal = 0
    let totalCommission = 0
    const producerPayouts = []

    for (const order of producerOrders) {
      const amount = Number(order.amount)

      if (!(amount > 0)) {
        return job.fail({ errorMessage: 'Bad amount for producer ' + order.producer, retries: 0 })
      }

      const commission = Math.round(amount * 0.05 * 100) / 100
      const share = Math.round((amount - commission) * 100) / 100

      producerPayouts.push({ producer: order.producer, amount, commission, share })

      orderTotal = orderTotal + amount
      totalCommission = totalCommission + commission
    }

    orderTotal = Math.round(orderTotal * 100) / 100
    totalCommission = Math.round(totalCommission * 100) / 100

    console.log('Total:', orderTotal, 'Commission:', totalCommission)
    console.log('Payouts:', producerPayouts)

    // orderId links this order to the Customer process through messages (the correlation key)
    const orderId = String(job.processInstanceKey)

    return job.complete({ orderId, orderTotal, totalCommission, producerPayouts })
  },
})

zeebe.createWorker({
  taskType: 'g37-create-payment-page',
  taskHandler: async (job) => {
    const orderTotal = Number(job.variables.orderTotal)
    const payouts = job.variables.producerPayouts

    if (!(orderTotal > 0) || !Array.isArray(payouts) || payouts.length === 0) {
      return job.fail({ errorMessage: 'No valid order to create a payment page for', retries: 0 })
    }

    const lineItems = []
    for (const p of payouts) {
      lineItems.push({
        price_data: {
          currency: 'gbp',
          product_data: { name: 'Order from ' + p.producer },
          unit_amount: Math.round(p.amount * 100),
        },
        quantity: 1,
      })
    }

    const page = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: lineItems,
      success_url: 'https://example.com/payment-finished',
      cancel_url: 'https://example.com/payment-cancelled',
    })

    console.log('create-payment-page: page ready', page.id)

    // Message flow to the Customer pool: starts the customer's "Pay on Stripe" process
    await zeebe.publishMessage({
      name: 'g37-payment-page-ready',
      correlationKey: job.variables.orderId,
      variables: { orderId: job.variables.orderId, orderTotal, checkoutUrl: page.url },
      timeToLive: MESSAGE_TTL_MS,
    })

    return job.complete({ checkoutSessionId: page.id, checkoutUrl: page.url })
  },
})

zeebe.createWorker({
  taskType: 'g37-check-payment',
  taskHandler: async (job) => {
    const sessionId = job.variables.checkoutSessionId

    if (!sessionId) {
      return job.fail({ errorMessage: 'No checkoutSessionId to check', retries: 0 })
    }

    const page = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['payment_intent'],
    })

    if (page.payment_status === 'paid') {
      const chargeId = page.payment_intent.latest_charge
      console.log('check-payment: paid, charge', chargeId)
      return job.complete({ paymentStatus: 'success', paymentReference: page.payment_intent.id, chargeId })
    }

    if (page.status === 'open') {
      await stripe.checkout.sessions.expire(sessionId)
    }

    let reason = 'not_paid'
    let errorCode = ''

    if (page.payment_intent && page.payment_intent.last_payment_error) {
      errorCode = page.payment_intent.last_payment_error.code
      if (errorCode === 'processing_error') {
        reason = 'unavailable'
      } else {
        reason = 'declined'
      }
    }

    console.log('check-payment: not paid, reason', reason, errorCode)
    return job.complete({ paymentStatus: 'failed', paymentFailureReason: reason })
  },
})

zeebe.createWorker({
  taskType: 'g37-notify-customer-payment-failed',
  taskHandler: async (job) => {
    const reason = job.variables.paymentFailureReason
    const attempts = Number(job.variables.paymentAttempts || 0) + 1

    let customerMessage = 'Your payment could not be completed. You can try again or cancel your order.'

    if (reason === 'declined') {
      customerMessage = 'Your card was declined by your bank. You can try a different card or cancel your order.'
    } else if (reason === 'unavailable') {
      customerMessage = 'Our payment service is temporarily unavailable. Your order has been kept. You can try again shortly or cancel.'
    }

    console.log('notify-customer-payment-failed: attempt', attempts, '->', customerMessage)

    // Message flow to the Customer pool: starts the customer's "retry or cancel" decision
    await zeebe.publishMessage({
      name: 'g37-payment-failed',
      correlationKey: job.variables.orderId,
      variables: { orderId: job.variables.orderId, customerMessage, paymentAttempts: attempts },
      timeToLive: MESSAGE_TTL_MS,
    })

    return job.complete({ customerMessage, paymentAttempts: attempts })
  },
})

zeebe.createWorker({
  taskType: 'g37-log-payment-outage',
  taskHandler: async (job) => {
    const entry = {
      time: new Date().toISOString(),
      processInstance: job.processInstanceKey,
      checkoutSessionId: job.variables.checkoutSessionId,
      reason: job.variables.paymentFailureReason,
    }

    fs.appendFileSync('payment-outages.log', JSON.stringify(entry) + '\n')
    console.log('log-payment-outage: logged for admin', entry)

    return job.complete({ outageLogged: true })
  },
})

zeebe.createWorker({
  taskType: 'g37-confirm-order',
  taskHandler: async (job) => {
    const summary = String(job.variables.basketSummary || '')
    const items = summary.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)

    if (items.length === 0) {
      return job.fail({ errorMessage: 'No items in basketSummary to confirm', retries: 0 })
    }

    for (const item of items) {
      if (STOCK[item] > 0) {
        STOCK[item] = STOCK[item] - 1
      }
    }

    const confirmedAt = new Date().toISOString()
    console.log('confirm-order: confirmed at', confirmedAt, 'items', items, 'stock now', STOCK)

    return job.complete({ orderStatus: 'confirmed', confirmedAt })
  },
})

zeebe.createWorker({
  taskType: 'g37-pay-producers',
  taskHandler: async (job) => {
    const payouts = job.variables.producerPayouts
    const chargeId = job.variables.chargeId

    if (!Array.isArray(payouts) || payouts.length === 0 || !chargeId) {
      return job.fail({ errorMessage: 'Missing producerPayouts or chargeId', retries: 0 })
    }

    for (const p of payouts) {
      if (!PRODUCER_ACCOUNTS[p.producer]) {
        return job.fail({ errorMessage: 'No Stripe account for producer ' + p.producer, retries: 0 })
      }
    }

    const producerTransfers = []

    for (const p of payouts) {
      const transfer = await stripe.transfers.create(
        {
          amount: Math.round(p.share * 100),
          currency: 'gbp',
          destination: PRODUCER_ACCOUNTS[p.producer],
          source_transaction: chargeId,
        },
        {
          idempotencyKey: job.processInstanceKey + '-' + p.producer,
        }
      )

      console.log('pay-producers: sent', p.share, 'to', p.producer, 'transfer', transfer.id)
      producerTransfers.push({ producer: p.producer, share: p.share, transferId: transfer.id })
    }

    return job.complete({ producerTransfers })
  },
})

zeebe.createWorker({
  taskType: 'g37-notify-producers',
  taskHandler: async (job) => {
    const payouts = job.variables.producerPayouts

    if (!Array.isArray(payouts) || payouts.length === 0) {
      return job.fail({ errorMessage: 'No producerPayouts to notify', retries: 0 })
    }

    const producerNotifications = []

    for (const p of payouts) {
      const message =
        'New confirmed order. Sales: £' + p.amount.toFixed(2) +
        ', marketplace commission (5%): £' + p.commission.toFixed(2) +
        ', £' + p.share.toFixed(2) + ' has been sent to your account.'

      console.log('notify-producers: to', p.producer, '->', message)
      producerNotifications.push({ producer: p.producer, message })
    }

    return job.complete({ producerNotifications })
  },
})

// Message end event "Payment finished": tells the platform the customer is done on the Stripe page
zeebe.createWorker({
  taskType: 'g37-customer-payment-done',
  taskHandler: async (job) => {
    const orderId = job.variables.orderId

    if (!orderId) {
      return job.fail({ errorMessage: 'No orderId to send the payment message for', retries: 0 })
    }

    await zeebe.publishMessage({
      name: 'g37-payment-done',
      correlationKey: orderId,
      variables: {},
      timeToLive: MESSAGE_TTL_MS,
    })

    console.log('customer-payment-done: sent for order', orderId)
    return job.complete({ paymentDoneSent: true })
  },
})

// Message end event "Decision sent": passes the customer's retry/cancel choice back to the platform
zeebe.createWorker({
  taskType: 'g37-customer-send-decision',
  taskHandler: async (job) => {
    const orderId = job.variables.orderId
    const retry = job.variables.Retry === true

    if (!orderId) {
      return job.fail({ errorMessage: 'No orderId to send the decision for', retries: 0 })
    }

    await zeebe.publishMessage({
      name: 'g37-customer-decision',
      correlationKey: orderId,
      variables: { Retry: retry },
      timeToLive: MESSAGE_TTL_MS,
    })

    console.log('customer-send-decision: order', orderId, 'retry =', retry)
    return job.complete({ decisionSent: true })
  },
})

console.log('Workers B running: g37-calculate-order-amounts, g37-create-payment-page, g37-check-payment, g37-notify-customer-payment-failed, g37-log-payment-outage, g37-confirm-order, g37-pay-producers, g37-notify-producers, g37-customer-payment-done, g37-customer-send-decision. Press Ctrl+C to stop.')