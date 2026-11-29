'use strict';

(function (root) {
  function formatMoney(tambala) {
    const value = BigInt(tambala);
    return `MWK ${(value / 100n).toLocaleString('en-MW')}.${(value % 100n).toString().padStart(2, '0')}`;
  }

  function estimate(amount, rateTambala) {
    if (typeof amount !== 'string' || !/^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/.test(amount)) {
      return { error: 'Enter an amount in MWK with up to 2 decimal places (maximum 99,999,999.99).' };
    }
    if (!Number.isSafeInteger(rateTambala) || rateTambala <= 0) {
      return { error: 'The price per litre is not configured for this fuel type.' };
    }
    const [whole, fraction = ''] = amount.split('.');
    const tambala = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
    if (tambala === 0n) return { error: 'Enter an amount greater than zero.' };
    const millilitres = tambala * 1000n / BigInt(rateTambala);
    if (millilitres === 0n) return { error: 'Enter enough to purchase at least 0.001 L at the current price.' };
    const litres = `${millilitres / 1000n}.${(millilitres % 1000n).toString().padStart(3, '0')}`;
    return { tambala: tambala.toString(), litres };
  }

  const fuelMath = { formatMoney, estimate };
  if (typeof module !== 'undefined' && module.exports) module.exports = fuelMath;
  else root.FuelMath = fuelMath;
})(globalThis);
