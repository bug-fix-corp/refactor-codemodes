export function formatPrice(cents, currency = 'USD') {
  return `${(cents / 100).toFixed(2)} ${currency}`;
}
