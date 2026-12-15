// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import type { CheckoutPayer } from '@endora-commerce/contracts';
import type { CartSummary } from '../../lib/api/cart';
import { StorefrontApiError } from '../../lib/api/client';
import { visibleText } from '../account/i18n/text';
import { actionsOf, form, redirectOf } from './actions';

/**
 * Issue #745 (and its comment) — checkout sent the placement refusal to
 * `/checkout/failure?reason=<sentence>`, and the failure page rendered it, so
 * a crafted link put any text under "We could not complete your order". The
 * reason is a code now. The same holds for `/checkout?couponError=`, and for
 * the failure page's pay-again, which lands on `/orders/:id?error=`.
 */

let locale = 'en-US';
let failure: Error | null = null;
let previewFailure: Error | null = null;
let methodsAvailable = false;
let deliveryAvailable = true;
let canTransact = true;
let checkoutPayers: CheckoutPayer[] = [];
let payerPaymentCode = 'payer-transfer';
let alternativePayment = false;
let paymentCurrency = 'PLN';
let orderPreviewPaymentIds: string[] = [];
let retry: { opened: boolean; nextAction: { kind: string } } = { opened: true, nextAction: { kind: 'none' } };

vi.mock('../../lib/session', () => ({
  getSessionCookie: async () => 'sess',
  getAnonCartCookie: async () => null,
  setAnonCartCookie: async () => undefined,
}));
vi.mock('../../lib/server-context', () => ({
  getServerContext: async () => ({ locale, ctx: { locale }, modules: { isPresent: () => true, presentIds: [], absentIds: [] } }),
}));
vi.mock('../../lib/i18n/navigation', () => ({
  localeRedirect: async (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock('../../lib/api/cart', () => ({
  CART_UNAVAILABLE: 'cart-unavailable',
  getCart: async () => ({ cart: basket() }),
  applyCartCoupon: async () => ({ outcome: 'rejected', reason: 'expired' }),
  clearCartCoupon: async () => undefined,
}));
vi.mock('../../lib/api/organization', () => ({
  listAddresses: async () => [],
  createAddress: async () => ({ id: 'a1' }),
}));
vi.mock('../../lib/api/related-payers', () => ({ listCheckoutPayers: async () => checkoutPayers }));
vi.mock('../../lib/api/methods', () => ({
  listDeliveryMethods: async () => methodsAvailable && deliveryAvailable ? [{ id: 'delivery-1', code: 'pickup', name: { 'en-US': 'Pickup' }, cost: { amount: 0, currency: 'PLN' }, status: 'active', adapter: 'personal_pickup', rendererKey: null }] : [],
  listPaymentMethods: async () => methodsAvailable ? [
    { id: 'payment-1', code: 'transfer', name: { 'en-US': 'Transfer' }, kind: 'bank_transfer', status: 'active', adapter: 'bank_transfer', additionalPrice: 5, currency: 'PLN', rendererKey: null },
    ...(alternativePayment ? [{ id: 'payment-2', code: 'compatible', name: { 'en-US': 'Compatible payment' }, kind: 'bank_transfer', status: 'active', adapter: 'bank_transfer', additionalPrice: 0, rendererKey: null }] : []),
  ] : [],
  listPaymentMethodsForPayer: async (_session: string, _ctx: unknown, id: string) => id === 'compatible-payer' ? [{
    id: 'payer-payment', code: payerPaymentCode, name: { 'en-US': 'Payer transfer' }, kind: 'bank_transfer', status: 'active', adapter: 'bank_transfer', additionalPrice: 0, currency: null, rendererKey: null,
  }] : [],
}));
vi.mock('../../lib/api/dictionary', () => ({ listCountries: async () => [] }));
vi.mock('../../lib/api/orders', () => ({
  placeOrder: async () => {
    throw failure ?? new Error('fetch failed');
  },
  previewOrderTotal: async (_session: string, input: { paymentMethodId: string }) => {
    orderPreviewPaymentIds.push(input.paymentMethodId);
    if (previewFailure) throw previewFailure;
    if (input.paymentMethodId === 'payment-1' && paymentCurrency !== 'PLN') {
      throw new StorefrontApiError(409, 'ORDER_CURRENCY_MISMATCH', 'incompatible', undefined, {
        code: 'payment_surcharge_currency_mismatch', methodType: 'payment', paymentCurrency, orderCurrency: 'PLN', lineCurrencies: ['PLN'],
      });
    }
    return { subtotal: 30, taxTotal: 0, deliveryTotal: 0, paymentSurcharge: 0, discountTotal: 0, total: 30, currency: 'PLN' };
  },
  getMyOrder: async (_session: string, id: string) => ({
    id,
    businessId: 'ORD-1',
    paymentStatus: 'failed',
    paymentMethod: { kind: 'gateway' },
  }),
}));
vi.mock('../../lib/api/payments', () => ({
  retryOrderPayment: async () => {
    if (failure) throw failure;
    return retry;
  },
}));
vi.mock('../../lib/api/credit-limit', () => ({ getMyCreditLimit: async () => null }));
vi.mock('../../lib/api/quick-order', () => ({ getResolvedQuickOrderDefaults: async () => null }));
vi.mock('../../lib/api/account', () => ({ getMe: async () => ({ organization: { canTransact } }) }));
vi.mock('../../components/CreditLimitWidget', () => ({ CreditLimitWidget: () => null }));

const { default: CheckoutPage } = await import('../../app/(commerce)/checkout/page');
const { default: FailurePage } = await import('../../app/(commerce)/checkout/failure/page');

function basket(): CartSummary {
  return {
    id: 'c1',
    customerAccountId: 'acc-1',
    organizationId: 'org-1',
    anonymousCartToken: null,
    items: [
      { id: 'l1', productId: 'p1', variantId: null, quantity: 3, unitPrice: { amount: 10, currency: 'PLN' }, productName: 'Bolt' },
    ],
    itemCount: 1,
    subtotal: { amount: 30, currency: 'PLN' },
  };
}

async function checkoutText(sp: Record<string, string>): Promise<string> {
  const tree = await CheckoutPage({ searchParams: Promise.resolve(sp) });
  return visibleText(renderToString(<>{tree}</>));
}

async function failureText(sp: Record<string, string>): Promise<string> {
  const tree = await FailurePage({ searchParams: Promise.resolve(sp) });
  return visibleText(renderToString(<>{tree}</>));
}

beforeEach(() => {
  locale = 'en-US';
  failure = null;
  previewFailure = null;
  methodsAvailable = false;
  deliveryAvailable = true;
  canTransact = true;
  checkoutPayers = [];
  payerPaymentCode = 'payer-transfer';
  alternativePayment = false;
  paymentCurrency = 'PLN';
  orderPreviewPaymentIds = [];
  retry = { opened: true, nextAction: { kind: 'none' } };
});

describe('checkout payment recovery when the payer changes', () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    methodsAvailable = true;
    paymentCurrency = 'EUR'; // the last buyer method is rejected by the preview
    checkoutPayers = ['compatible-payer', 'incompatible-payer'].map((id) => ({
      payerOrganizationId: id, name: id, taxId: 'PL1234567890', commercialTerms: 'buyer',
      billingAddresses: [{ id: `billing-${id}`, recipientName: id, street: 'Street 1', city: 'City', postalCode: '00-001', country: 'PL', phone: null }],
      paymentMethodIds: null, creditAvailable: null,
    }));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  async function mount() {
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    const page = await CheckoutPage({ searchParams: Promise.resolve({}) });
    await act(async () => root.render(page));
    return [...host.querySelectorAll<HTMLButtonElement>('button[type="submit"]')]
      .find((button) => button.textContent?.trim() === 'Place order')!;
  }

  async function choose(id: string) {
    const payer = host.querySelector<HTMLSelectElement>('select[name="payerOrganizationId"]')!;
    await act(async () => {
      payer.value = id;
      payer.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  it('unblocks for the payer with a free method and blocks again for the buyer or an incompatible payer', async () => {
    const submit = await mount();
    const delivery = host.querySelector('input[name="deliveryMethodId"][value="delivery-1"]');
    expect(delivery).not.toBeNull();
    expect(submit.dataset.blocked).toBe('no-payment-method');
    await choose('compatible-payer');
    expect(new FormData(submit.form!).get('paymentMethodId')).toBe('payer-payment');
    expect(submit.disabled).toBe(false);
    expect(host.querySelector('#checkout-payment-currency-mismatch')).toBeNull();
    await choose('incompatible-payer');
    expect(submit.dataset.blocked).toBe('no-payment-method');
    await choose('compatible-payer');
    expect(submit.disabled).toBe(false);
    await choose('');
    expect(submit.dataset.blocked).toBe('no-payment-method');
    expect(host.querySelector('#checkout-payment-currency-mismatch')).not.toBeNull();
  });

  it.each(['no-delivery-method', 'moderation'])('keeps %s independent of payer selection', async (block) => {
    if (block === 'no-delivery-method') deliveryAvailable = false;
    else canTransact = false;
    const submit = await mount();
    await choose('compatible-payer');
    expect(new FormData(submit.form!).get('paymentMethodId')).toBe('payer-payment');
    expect(submit.dataset.blocked).toBe(block);
  });

  it('stays blocked when the payer has only a wallet the browser cannot select', async () => {
    payerPaymentCode = 'probe_apple_pay';
    const submit = await mount();
    await choose('compatible-payer');
    expect(new FormData(submit.form!).get('paymentMethodId')).toBeNull();
    expect(submit.dataset.blocked).toBe('no-payment-method');
  });
});

describe('checkout currency preview', () => {
  it('explains an incompatible preview and recovers after a compatible selection', async () => {
    methodsAvailable = true;
    previewFailure = new StorefrontApiError(409, 'ORDER_CURRENCY_MISMATCH', 'incompatible');
    const refused = await checkoutText({});
    expect(refused).toContain('The selected delivery method no longer matches your basket’s currency');
    expect(refused).not.toContain('Subtotal');
    previewFailure = null;
    const recovered = await checkoutText({});
    expect(recovered).not.toContain('The selected delivery method no longer matches your basket’s currency');
    expect(recovered).toContain('Subtotal');
  });

  it.each([
    ['en-US', 'The selected payment method no longer matches your basket’s currency.', 'The selected delivery method no longer matches'],
    ['pl-PL', 'Wybrana metoda płatności nie odpowiada już walucie koszyka.', 'Wybrana metoda dostawy nie odpowiada'],
  ])('drops a stale surcharge, keeps delivery available, and previews a compatible fallback (%s)', async (language, payment, delivery) => {
    locale = language;
    methodsAvailable = true;
    alternativePayment = true;
    // The catalogue still says PLN; the order preview reads the newly edited EUR surcharge.
    paymentCurrency = 'EUR';
    const html = renderToString(<>{await CheckoutPage({ searchParams: Promise.resolve({}) })}</>);
    expect(visibleText(html)).toContain(payment);
    expect(visibleText(html)).not.toContain(delivery);
    expect(html).toContain('value="delivery-1"');
    expect(html).not.toContain('value="payment-1"');
    expect(html).toContain('value="payment-2"');
    expect(html).not.toMatch(/data-blocked=/);
    expect(orderPreviewPaymentIds).toEqual(['payment-1', 'payment-2']);
  });

  it('blocks on payment rather than delivery with no fallback, then recovers on refresh', async () => {
    methodsAvailable = true;
    paymentCurrency = 'EUR';
    const refused = renderToString(<>{await CheckoutPage({ searchParams: Promise.resolve({}) })}</>);
    expect(refused).toContain('data-blocked="no-payment-method"');
    expect(refused).toContain('Refresh checkout');
    expect(refused).toContain('value="delivery-1"');
    paymentCurrency = 'PLN';
    const refreshed = renderToString(<>{await CheckoutPage({ searchParams: Promise.resolve({}) })}</>);
    expect(refreshed).toContain('value="payment-1"');
    expect(refreshed).not.toMatch(/data-blocked=/);
    expect(refreshed).not.toContain('Refresh checkout');
  });
});

describe('a crafted ?reason= never reaches the checkout failure page', () => {
  it.each(['Twoja rola wymaga akceptacji… zadzwoń pod 555 000 111', 'SOMETHING_ELSE', 'constructor'])(
    '%s',
    async (crafted) => {
      const out = await failureText({ reason: crafted });
      expect(out).not.toContain(crafted);
      expect(out).toContain('Something went wrong while placing your order');
    },
  );
});

describe('each placement code reads in English and Polish on the failure page', () => {
  it.each([
    [
      'ORDER_CART_APPROVAL_REQUIRED.cart_approval_not_submitted',
      'Your role requires approval of this cart before it can be ordered. Send it for approval first.',
      'Twoja rola wymaga akceptacji tego koszyka przed zamówieniem. Najpierw wyślij go do akceptacji.',
    ],
    [
      'CART_PRICE_CHANGED',
      'The prices in your cart have changed. Review your cart and place the order again.',
      'Ceny w Twoim koszyku uległy zmianie. Sprawdź koszyk i złóż zamówienie ponownie.',
    ],
    [
      'ORDER_CURRENCY_MISMATCH',
      'The basket prices and delivery method must use one currency. Review the basket; if its prices match, choose a delivery method in that currency.',
      'Ceny w koszyku i metoda dostawy muszą być w jednej walucie. Sprawdź koszyk; jeśli ceny są w jednej walucie, wybierz metodę dostawy w tej walucie.',
    ],
    [
      'ORDER_CURRENCY_MISMATCH.payment_surcharge_currency_mismatch',
      'The selected payment method no longer matches your basket’s currency.',
      'Wybrana metoda płatności nie odpowiada już walucie koszyka.',
    ],
    [
      'LIMIT_INSUFFICIENT',
      'The available credit limit does not cover this order. Reduce the order or choose a different payment method.',
      'Dostępny limit kredytowy nie pokrywa wartości tego zamówienia. Zmniejsz zamówienie albo wybierz inną metodę płatności.',
    ],
    ['PLACE_FAILED', 'Could not place the order.', 'Nie udało się złożyć zamówienia.'],
  ])('%s', async (code, en, pl) => {
    expect(await failureText({ reason: code })).toContain(en);
    locale = 'pl-PL';
    expect(await failureText({ reason: code })).toContain(pl);
  });
});

/**
 * Issue #791 — the figures the backend's sentences carried come back as typed
 * values, validated when the page reads them; one out of shape is dropped and
 * the code reads as its bare sentence.
 */
describe('the failure page reads a refusal’s figures as typed values (issue #791)', () => {
  const limit = { reason: 'LIMIT_INSUFFICIENT', available: '1000.00', total: '1250.50', currency: 'PLN' };

  it('a credit-limit refusal names both amounts, in English and Polish', async () => {
    const en = await failureText(limit);
    expect(en).toContain('The available credit limit (PLN 1,000.00) does not cover this order (PLN 1,250.50).');
    locale = 'pl-PL';
    const pl = await failureText(limit);
    expect(pl).toContain('Dostępny limit kredytowy (1000,00 zł) nie pokrywa wartości tego zamówienia (1250,50 zł).');
  });

  it.each([
    { available: 'abc' },
    { available: '-50.00' },
    { total: 'NaN' },
    { total: '1e3' },
    { currency: 'pln' },
    { currency: 'ZŁ' },
    { currency: 'PLN<b>' },
    { currency: '' },
  ])('a figure out of shape (%o) reads as the bare sentence', async (crafted) => {
    const out = await failureText({ ...limit, ...crafted });
    expect(out).toContain(
      'The available credit limit does not cover this order. Reduce the order or choose a different payment method.',
    );
    expect(out).not.toContain('NaN');
    expect(out).not.toContain('abc');
  });

  it('a minimum refusal names the minimum, in English and Polish', async () => {
    const sp = { reason: 'PRODUCT_BELOW_MINIMUM_QUANTITY', min: '10' };
    expect(await failureText(sp)).toContain('A product is below its minimum order quantity (10 pcs).');
    locale = 'pl-PL';
    expect(await failureText(sp)).toContain('Ilość produktu jest poniżej minimalnej ilości zamówienia (10 szt.).');
  });

  it('a packaging-unit minimum names the number of units, never a unit name', async () => {
    const sp = { reason: 'PACKAGING_UNIT_BELOW_MINIMUM_QUANTITY', min: '2' };
    expect(await failureText(sp)).toContain('A product must be ordered in more packaging units (minimum: 2).');
    locale = 'pl-PL';
    expect(await failureText(sp)).toContain('Produkt trzeba zamówić w większej liczbie jednostek opakowania (minimum: 2).');
  });

  it('a minimum out of shape reads as the bare sentence', async () => {
    const out = await failureText({ reason: 'PRODUCT_BELOW_MINIMUM_QUANTITY', min: '10 pcs, call 555' });
    expect(out).not.toContain('call 555');
    expect(out).toContain('A product is below its minimum order quantity. Increase the quantity and try again.');
  });

  it('figures beside a code that carries none are ignored', async () => {
    const out = await failureText({ reason: 'CART_PRICE_CHANGED', min: '10', available: '1.00', total: '2.00', currency: 'PLN' });
    expect(out).toContain('The prices in your cart have changed. Review your cart and place the order again.');
    expect(out).not.toContain('10 pcs');
  });

  it('the placement carries the credit-limit figures beside the code', async () => {
    failure = new StorefrontApiError(409, 'LIMIT_INSUFFICIENT', 'Dostępny limit kredytowy…', undefined, {
      availableAmount: '1000.00',
      orderTotal: '1250.50',
      currency: 'PLN',
    });
    const tree = await CheckoutPage({ searchParams: Promise.resolve({}) });
    const action = actionsOf(tree).get('submitAction')!;
    expect(await redirectOf(() => action(form({ deliveryAddressId: 'a1', billingSameAsShipping: 'on' }) as never))).toBe(
      '/checkout/failure?reason=LIMIT_INSUFFICIENT&available=1000.00&total=1250.50&currency=PLN',
    );
  });

  // Architect ruling on #831 (Q2): a limit lowered below what is already used has a negative
  // available amount; the figure written is clamped at 0, and the reader stays strict.
  it('a negative available amount is written as 0', async () => {
    failure = new StorefrontApiError(409, 'LIMIT_INSUFFICIENT', 'Dostępny limit kredytowy…', undefined, {
      availableAmount: '-50.00',
      orderTotal: '1250.50',
      currency: 'PLN',
    });
    const tree = await CheckoutPage({ searchParams: Promise.resolve({}) });
    const action = actionsOf(tree).get('submitAction')!;
    const to = await redirectOf(() => action(form({ deliveryAddressId: 'a1', billingSameAsShipping: 'on' }) as never));
    expect(to).toBe('/checkout/failure?reason=LIMIT_INSUFFICIENT&available=0&total=1250.50&currency=PLN');
    const out = await failureText(Object.fromEntries(new URL(to, 'http://x').searchParams));
    expect(out).toContain('The available credit limit (PLN 0.00) does not cover this order (PLN 1,250.50).');
  });

  it('the placement carries the minimum beside the code', async () => {
    failure = new StorefrontApiError(422, 'PRODUCT_BELOW_MINIMUM_QUANTITY', '"Bolt" has a minimum…', undefined, {
      productName: 'Bolt',
      minimum: 10,
    });
    const tree = await CheckoutPage({ searchParams: Promise.resolve({}) });
    const action = actionsOf(tree).get('submitAction')!;
    expect(await redirectOf(() => action(form({ deliveryAddressId: 'a1', billingSameAsShipping: 'on' }) as never))).toBe(
      '/checkout/failure?reason=PRODUCT_BELOW_MINIMUM_QUANTITY&min=10',
    );
  });
});

/** Issue #832 — the order-minimum-value refusal's figures, as typed values validated on read. */
describe('the failure page names an order-minimum-value refusal’s figures (issue #832)', () => {
  const below = { reason: 'ORDER_BELOW_MINIMUM_VALUE', minValue: '100.00', subtotal: '80.00', currency: 'PLN' };

  it('names the subtotal and the minimum, in English and Polish', async () => {
    expect(await failureText(below)).toContain(
      'The value of the order (PLN 80.00) is below the minimum order value of this store (PLN 100.00).',
    );
    locale = 'pl-PL';
    expect(await failureText(below)).toContain(
      'Wartość zamówienia (80,00 zł) jest niższa od minimalnej wartości zamówienia w tym sklepie (100,00 zł).',
    );
  });

  it.each([
    { minValue: 'abc' },
    { minValue: '1e3' },
    { subtotal: 'NaN' },
    { subtotal: '-5' },
    { subtotal: '80.005' },
    { currency: 'pln' },
    { currency: 'PLN<b>' },
  ])('a figure out of shape (%o) reads as the bare sentence', async (crafted) => {
    const out = await failureText({ ...below, ...crafted });
    expect(out).toContain('The value of the order is below the minimum order value of this store.');
    expect(out).not.toContain('NaN');
  });

  it('the placement carries the figures beside the code', async () => {
    failure = new StorefrontApiError(422, 'ORDER_BELOW_MINIMUM_VALUE', 'Order total 80.00 is below the minimum 100.00…', undefined, {
      minimum: '100.00',
      subtotal: '80.00',
      currency: 'PLN',
    });
    const tree = await CheckoutPage({ searchParams: Promise.resolve({}) });
    const action = actionsOf(tree).get('submitAction')!;
    expect(await redirectOf(() => action(form({ deliveryAddressId: 'a1', billingSameAsShipping: 'on' }) as never))).toBe(
      '/checkout/failure?reason=ORDER_BELOW_MINIMUM_VALUE&minValue=100.00&subtotal=80.00&currency=PLN',
    );
  });
});

describe('checkout’s placement redirects with a code, never a sentence', () => {
  async function submit(): Promise<string> {
    const tree = await CheckoutPage({ searchParams: Promise.resolve({}) });
    const action = actionsOf(tree).get('submitAction')!;
    return redirectOf(() => action(form({ deliveryAddressId: 'a1', billingSameAsShipping: 'on' }) as never));
  }

  it('carries the refinement of an approval refusal', async () => {
    failure = new StorefrontApiError(409, 'ORDER_CART_APPROVAL_REQUIRED', 'Twoja rola wymaga akceptacji…', undefined, {
      code: 'cart_approval_not_submitted',
    });
    expect(await submit()).toBe('/checkout/failure?reason=ORDER_CART_APPROVAL_REQUIRED.cart_approval_not_submitted');
  });

  it('carries only the recognized payment currency refinement, leaving legacy delivery unchanged', async () => {
    failure = new StorefrontApiError(409, 'ORDER_CURRENCY_MISMATCH', 'not displayable', undefined, {
      code: 'payment_surcharge_currency_mismatch', methodType: 'payment', paymentCurrency: 'EUR',
    });
    expect(await submit()).toBe('/checkout/failure?reason=ORDER_CURRENCY_MISMATCH.payment_surcharge_currency_mismatch');
    failure = new StorefrontApiError(409, 'ORDER_CURRENCY_MISMATCH', 'not displayable', undefined, {
      orderCurrency: 'EUR', lineCurrencies: ['PLN'],
    });
    expect(await submit()).toBe('/checkout/failure?reason=ORDER_CURRENCY_MISMATCH');
  });

  it('carries PLACE_FAILED for anything it cannot name', async () => {
    failure = new StorefrontApiError(500, 'INTERNAL', 'Database exploded.');
    expect(await submit()).toBe('/checkout/failure?reason=PLACE_FAILED');
    failure = null;
    expect(await submit()).toBe('/checkout/failure?reason=PLACE_FAILED');
  });
});

describe('checkout’s ?error= and ?couponError= never echo the URL', () => {
  it('a crafted ?error= shows nothing — no checkout action produces one', async () => {
    const out = await checkoutText({ error: 'Pay to IBAN PL00 0000' });
    expect(out).not.toContain('Pay to IBAN');
  });

  // Issue #1250 — the coupon action answers its refusal as state, so the parameter is not read.
  it('a crafted ?couponError= shows nothing', async () => {
    const out = await checkoutText({ couponError: 'Use code FREE at evil.example' });
    expect(out).not.toContain('evil.example');
    expect(out).not.toContain('This coupon could not be applied.');
  });

  it('a coupon refusal answers its reason worded in the page language, never a redirect', async () => {
    const tree = await CheckoutPage({ searchParams: Promise.resolve({}) });
    const coupon = actionsOf(tree).get('couponAction')! as unknown as (
      prev: null,
      data: FormData,
    ) => Promise<{ outcome: string; message: string | null }>;
    expect(await coupon(null, form({ couponCode: 'SPRING', couponIntent: 'apply' }))).toEqual({
      outcome: 'rejected',
      code: 'SPRING',
      message: 'This coupon has expired.',
    });
    locale = 'pl-PL';
    expect((await coupon(null, form({ couponCode: 'SPRING', couponIntent: 'apply' }))).message).toBe('Ten kupon wygasł.');
  });
});

describe('the failure page’s pay-again lands on the order with a code', () => {
  async function payAgain(): Promise<string> {
    const tree = await FailurePage({ searchParams: Promise.resolve({ id: 'o1', outcome: 'failed' }) });
    const action = actionsOf(tree).get('payAgainAction')!;
    return redirectOf(() => action(form({ id: 'o1' }) as never));
  }

  it('carries PAYMENT_RETRY_IN_PROGRESS when no new attempt opened', async () => {
    retry = { opened: false, nextAction: { kind: 'none' } };
    expect(await payAgain()).toBe('/orders/o1?error=PAYMENT_RETRY_IN_PROGRESS');
  });

  it('carries the API code it names, or PAYMENT_RETRY_FAILED', async () => {
    failure = new StorefrontApiError(409, 'PAYMENT_NOT_DUE', 'This order is not awaiting payment.');
    expect(await payAgain()).toBe('/orders/o1?error=PAYMENT_NOT_DUE');
    failure = new StorefrontApiError(500, 'INTERNAL', 'Database exploded.');
    expect(await payAgain()).toBe('/orders/o1?error=PAYMENT_RETRY_FAILED');
  });
});
