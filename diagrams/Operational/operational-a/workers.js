// Job workers for Operational BPMN A "Checkout and Order Preparation" (Group 37, Wishmi).
// AI-assisted draft (Claude), reviewed, tested and understood by Wishmi.
// Credentials are loaded from a local .env file (Camunda Console: API > client > Env Vars)
// and are never committed. Run with: node --env-file=.env workers.js
const { Camunda8 } = require('@camunda8/sdk')

// Create the Camunda 8 client and open a gRPC connection to the Zeebe engine
// of the shared cluster (configuration is read from environment variables).
const camunda = new Camunda8()
const zeebe = camunda.getZeebeGrpcApiClient()

// In-memory stock table that simulates the "Product & Stock Data" store
// from the strategic model. A value of 0 represents an out-of-stock product.
const STOCK = { apples: 20, carrots: 0, eggs: 12, honey: 5 }

// Worker for the service task "Check stock for all items" (job type: g37-check-stock).
// Input process variable:  basketSummary (comma-separated list of items from the Review basket form).
// Output process variable: stockAvailable (boolean), evaluated by the exclusive gateway
// "All items in stock?" to choose between the happy path and the unavailable-items path.
zeebe.createWorker({
  taskType: 'g37-check-stock',
  taskHandler: async (job) => {
    // Normalise the input: split on commas, trim whitespace, lower-case, drop empty entries.
    const summary = String(job.variables.basketSummary || '')
    const items = summary.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    // An item blocks the order only if it exists in the table with zero units;
    // unknown items are treated as available (a real system would query the stock service).
    const outOfStock = items.filter(i => i in STOCK && STOCK[i] === 0)
    console.log('check-stock:', { items, outOfStock })
    // Complete the job and merge stockAvailable back into the process instance variables.
    return job.complete({ stockAvailable: outOfStock.length === 0 })
  },
})

// Worker for the service task "Arrange home delivery" (job type: g37-arrange-home-delivery).
// Input process variable:  deliveryAddress (entered in the "Enter delivery address" form).
// Exception flow: if no address is provided, the worker throws the BPMN error
// DELIVERY_NOT_AVAILABLE, which is caught by the error boundary event attached to this task
// and routed to "Notify customer: delivery not available".
zeebe.createWorker({
  taskType: 'g37-arrange-home-delivery',
  taskHandler: async (job) => {
    const address = String(job.variables.deliveryAddress || '').trim()
    console.log('arrange-home-delivery:', { address })
    if (!address) {
      // Business error (not a technical failure): the process handles it by design.
      return job.error('DELIVERY_NOT_AVAILABLE', 'No delivery address given')
    }
    // Normal flow: mark delivery as arranged and continue.
    return job.complete({ deliveryArranged: true })
  },
})

console.log('Workers running: g37-check-stock, g37-arrange-home-delivery. Press Ctrl+C to stop.')
