// Stripe's configured frequencies, in default checkout order. The app only advertises them while billing is on.
function configuredPlans(cfg) {
  return [
    { key: 'monthly', label: 'Monthly', interval: 'month', price: cfg.PRICE_ID },
    { key: 'annual', label: 'Yearly', interval: 'year', price: cfg.PRICE_ID_ANNUAL },
  ].filter(({ price }) => price);
}

module.exports = { configuredPlans };
