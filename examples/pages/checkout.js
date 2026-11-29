// UI & formatting imports currently routed through barrel files
import { PrimaryButton, openModal } from '../components/index.js';
import { formatPrice } from '../utils';

export function renderCheckout(order, cart, hooks) {
  const city =
    order &&
    order.customer &&
    order.customer.address &&
    order.customer.address.city;

  const firstItemPrice =
    cart && cart.items && cart.items[0] && cart.items[0].price;

  if (hooks && hooks.onBeforeRender && hooks.onBeforeRender(order)) {
    openModal('Checkout', city || 'Unknown city');
  }

  return PrimaryButton(formatPrice(firstItemPrice || 0));
}
