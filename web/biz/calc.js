// Pure line and document arithmetic for sales and purchases. No I/O, no clocks.
//
// Rounding (documented, tested): every line is rounded to whole paise, half-up, from exact
// BigInt products; the document total is the plain sum of rounded lines (no invoice-level
// re-rounding). Prices are tax-exclusive and tax is charged only when the user typed a rate.
import { MAX_PAISE, addChecked, mulDivHalfUp, parsePercentBp, parseQty3, parseRupees } from '../money.js';

export function computeLine({ qty3, ratePaise, discountPaise = null, discountBp = null, taxBp = null }) {
  if ((discountBp != null && !(discountBp >= 0 && discountBp <= 10000)) || (taxBp != null && !(taxBp >= 0 && taxBp <= 10000))) throw new Error('A percentage must be between 0 and 100.');
  const grossPaise = mulDivHalfUp(qty3, ratePaise, 1000);
  let discount = 0;
  if (discountBp != null) discount = mulDivHalfUp(grossPaise, discountBp, 10000);
  else if (discountPaise != null) discount = discountPaise;
  if (discount > grossPaise) throw new Error('A discount cannot be more than the line amount.');
  const taxablePaise = grossPaise - discount;
  const taxPaise = taxBp == null ? 0 : mulDivHalfUp(taxablePaise, taxBp, 10000);
  const totalPaise = taxablePaise + taxPaise;
  if (totalPaise > MAX_PAISE) throw new Error('This line is outside the supported range.');
  return { grossPaise, discountPaise: discount, taxablePaise, taxPaise, totalPaise };
}

export function computeTotals(lines) {
  const sum = key => addChecked(0, ...lines.map(line => line[key]));
  const totals = { grossPaise: sum('grossPaise'), discountPaise: sum('discountPaise'), taxablePaise: sum('taxablePaise'), taxPaise: sum('taxPaise'), totalPaise: sum('totalPaise') };
  if (totals.totalPaise > MAX_PAISE) throw new Error('The document total is outside the supported range.');
  return totals;
}

const text = (value, max) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, max + 1);

// raw: { itemId, name, unit, qty, rate, discount, tax, hsn, tracked }. Strings in, typed line out.
export function normalizeLine(raw, index) {
  const errors = {};
  const at = key => `lines.${index}.${key}`;
  const name = text(raw.name, 120);
  if (!name || name.length > 120 || /[\u0000-\u001f]/.test(name)) errors[at('name')] = 'Enter an item name (at most 120 characters).';
  const unit = text(raw.unit, 16) || 'pcs';
  if (unit.length > 16) errors[at('unit')] = 'Unit is too long.';
  let qty3 = 0;
  let ratePaise = 0;
  let discountPaise = null;
  let discountBp = null;
  let taxBp = null;
  try { qty3 = parseQty3(raw.qty); } catch (error) { errors[at('qty')] = raw.qty === '' || raw.qty == null ? 'Enter the quantity. It is never guessed.' : error.message; }
  try { ratePaise = parseRupees(raw.rate); } catch { errors[at('rate')] = raw.rate === '' || raw.rate == null ? 'Enter the price. Use 0 only for a free item.' : 'Enter the price in rupees, at most two decimals.'; }
  const discount = String(raw.discount ?? '').trim();
  if (discount) {
    try {
      if (discount.endsWith('%')) discountBp = parsePercentBp(discount.slice(0, -1));
      else discountPaise = parseRupees(discount);
    } catch { errors[at('discount')] = 'Enter a discount like 10% or an amount in rupees.'; }
  }
  const tax = String(raw.tax ?? '').trim();
  if (tax) { try { taxBp = parsePercentBp(tax.replace(/%$/, '')); } catch { errors[at('tax')] = 'Enter the tax percentage you want to charge, e.g. 12 or 5.5.'; } }
  const hsn = String(raw.hsn ?? '').trim();
  if (hsn && !/^[0-9A-Za-z]{2,10}$/.test(hsn)) errors[at('hsn')] = 'HSN/SAC is saved exactly as typed: 2 to 10 letters or digits.';
  let figures = {};
  if (!Object.keys(errors).length) {
    try { figures = computeLine({ qty3, ratePaise, discountPaise, discountBp, taxBp }); }
    catch (error) { errors[at('rate')] = error.message; }
  }
  const itemId = raw.itemId ? String(raw.itemId) : null;
  return {
    errors,
    line: { itemId, name, unit, qty3, ratePaise, discountPaise: figures.discountPaise ?? 0, discountBp, taxBp, hsn, tracked: Boolean(itemId && raw.tracked), grossPaise: figures.grossPaise ?? 0, taxablePaise: figures.taxablePaise ?? 0, taxPaise: figures.taxPaise ?? 0, totalPaise: figures.totalPaise ?? 0 },
  };
}
