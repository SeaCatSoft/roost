/* =============================================================================
   Roost — contract terms form

   One form for a pen's contract (030), used in two places: the Pens screen,
   where a pen is put under contract or its terms changed, and Start a cycle,
   where the terms are set as the flock goes in. Both save through
   save_pen_contract, so the rules about renegotiating live in the database,
   not here.

   createContractForm(host, { customers, onChange }) draws the fields into
   `host` and returns:
     set(p)       fill from a v_pens row (or {} for a blank form)
     read()       { error } or { args } ready for save_pen_contract, without
                  p_house_id
     sameAs(p)    true when the form says exactly what pen p already has
     buyerFeeds() whether "the buyer supplies the feed" is ticked
   ========================================================================== */

const UNIT = { per_lb: 'per lb', per_kg: 'per kg', per_bird: 'per bird' };

const HTML = `
  <div class="field">
    <label for="kBuyer">Buyer</label>
    <input id="kBuyer" type="text" list="buyerList" placeholder="Who takes the birds" autocomplete="off">
    <datalist id="buyerList"></datalist>
    <span class="field__hint">Pick one of your customers or type a new name.</span>
  </div>

  <div class="field">
    <label>They pay</label>
    <div class="segment" data-k="basis">
      <button type="button" data-value="per_lb" aria-pressed="true" data-press>Per lb live</button>
      <button type="button" data-value="per_kg" aria-pressed="false" data-press>Per kg live</button>
      <button type="button" data-value="per_bird" aria-pressed="false" data-press>Per bird</button>
    </div>
  </div>

  <div class="setting-grid">
    <label class="setting">
      <span class="setting__label">Price</span>
      <span class="setting__input">
        <span class="setting__unit">$</span>
        <input id="kPrice" type="number" inputmode="decimal" min="0" step="0.01" placeholder="0.00">
        <span class="setting__unit" id="kPriceUnit">per lb</span>
      </span>
    </label>
  </div>

  <div class="field" style="margin-top:1.25rem">
    <label>The buyer supplies</label>
    <label style="display:flex;gap:.6rem;align-items:center;cursor:pointer;margin-top:.35rem">
      <input id="kChicks" type="checkbox" style="width:18px;height:18px;flex:none">
      <span>The chicks</span>
    </label>
    <div class="setting-grid" id="kChickRow" hidden style="margin:.5rem 0 .25rem 1.7rem">
      <label class="setting">
        <span class="setting__label">Charge per chick</span>
        <span class="setting__input">
          <span class="setting__unit">$</span>
          <input id="kChickCharge" type="number" inputmode="decimal" min="0" step="0.01" placeholder="0.00">
        </span>
      </label>
    </div>
    <label style="display:flex;gap:.6rem;align-items:center;cursor:pointer;margin-top:.6rem">
      <input id="kFeed" type="checkbox" style="width:18px;height:18px;flex:none">
      <span>The feed</span>
    </label>
    <span class="field__hint" id="kFeedHint" hidden>
      Feed has no fixed price here — each delivery records what the buyer charged for it.
    </span>
  </div>

  <div class="field" id="kDeductRow" hidden>
    <label>What they supply is</label>
    <div class="segment" data-k="deduct">
      <button type="button" data-value="true" aria-pressed="true" data-press>Deducted from my payout</button>
      <button type="button" data-value="false" aria-pressed="false" data-press>Covered by the buyer</button>
    </div>
  </div>

  <div class="field">
    <label for="kNotes">Notes</label>
    <input id="kNotes" type="text" placeholder="Optional — pickup terms, weight range, anything agreed">
  </div>

  <p class="caption" id="kSummary" style="margin:.25rem 0 1rem"></p>`;

export function createContractForm(host, { customers = [], onChange = () => {} } = {}) {
  host.innerHTML = HTML;
  const q = (id) => host.querySelector(`#${id}`);
  const st = { basis: 'per_lb', deduct: true };

  customers.forEach((c) => {
    const o = document.createElement('option');
    o.value = c.name;
    q('buyerList').appendChild(o);
  });

  const setSegment = (name, value) => host.querySelectorAll(`[data-k="${name}"] button`).forEach((b) =>
    b.setAttribute('aria-pressed', String(b.getAttribute('data-value') === String(value))));
  host.querySelectorAll('[data-k] button').forEach((btn) => btn.addEventListener('click', () => {
    const name = btn.parentElement.getAttribute('data-k');
    const v = btn.getAttribute('data-value');
    setSegment(name, v);
    if (name === 'basis') st.basis = v; else st.deduct = v === 'true';
    sync();
  }));
  ['kChicks', 'kFeed'].forEach((id) => q(id).addEventListener('change', sync));
  ['kBuyer', 'kPrice', 'kChickCharge', 'kNotes'].forEach((id) => q(id).addEventListener('input', sync));

  /* Shows only the questions that apply, and says the deal back in one
     sentence so a wrong tick is caught before it is saved. */
  function sync() {
    const chicks = q('kChicks').checked, feed = q('kFeed').checked;
    q('kPriceUnit').textContent = UNIT[st.basis];
    q('kChickRow').hidden = !chicks;
    q('kFeedHint').hidden = !feed;
    q('kDeductRow').hidden = !(chicks || feed);

    const buyer = q('kBuyer').value.trim() || 'The buyer';
    const price = Number(q('kPrice').value);
    let s = `${buyer} pays $${(price || 0).toFixed(2)} ${UNIT[st.basis]}${st.basis === 'per_bird' ? '' : ' live weight'}`;
    if (chicks || feed) {
      const what = [chicks && 'chicks', feed && 'feed'].filter(Boolean).join(' and ');
      s += `, supplies the ${what}, and ${st.deduct ? 'takes their cost off your payout' : 'covers their cost'}.`;
    } else {
      s += '. You supply the chicks and the feed.';
    }
    q('kSummary').textContent = s;
    onChange();
  }

  function set(p = {}) {
    q('kBuyer').value = p.buyer_name || '';
    q('kPrice').value = p.price != null ? Number(p.price) : '';
    q('kChicks').checked = !!p.buyer_supplies_chicks;
    q('kChickCharge').value = p.chick_charge != null ? Number(p.chick_charge) : '';
    q('kFeed').checked = !!p.buyer_supplies_feed;
    q('kNotes').value = p.contract_notes || '';
    st.basis = p.price_basis || 'per_lb';
    st.deduct = p.contract_id ? !!p.inputs_deducted : true;
    setSegment('basis', st.basis);
    setSegment('deduct', st.deduct);
    sync();
  }

  function read() {
    const buyer = q('kBuyer').value.trim();
    const price = Number(q('kPrice').value);
    const chicks = q('kChicks').checked, feed = q('kFeed').checked;
    const chickCharge = q('kChickCharge').value === '' ? null : Number(q('kChickCharge').value);

    if (!buyer) return { error: 'Say who the buyer is.' };
    if (q('kPrice').value === '' || !(price >= 0)) return { error: 'Enter the price the buyer pays.' };
    if (chicks && st.deduct && chickCharge === null) {
      return { error: 'Enter what the buyer charges per chick — it is what comes off your payout.' };
    }
    if (chickCharge !== null && !(chickCharge >= 0)) return { error: 'The charge per chick cannot be negative.' };

    const customer = customers.find((c) => c.name.toLowerCase() === buyer.toLowerCase());
    return {
      args: {
        p_buyer_name: customer ? customer.name : buyer,
        p_price_basis: st.basis,
        p_price: price,
        p_buyer_supplies_chicks: chicks,
        p_chick_charge: chicks ? chickCharge : null,
        p_buyer_supplies_feed: feed,
        p_inputs_deducted: st.deduct,
        p_customer_id: customer ? customer.id : null,
        p_notes: q('kNotes').value.trim() || null
      }
    };
  }

  /* Unchanged terms are not saved again: once a finished flock has been
     raised under a contract, saving it starts a new one, and a copy of the
     same terms would be noise in the pen's history. */
  function sameAs(p) {
    if (!p || !p.contract_id) return false;
    const r = read();
    if (r.error) return false;
    const a = r.args;
    const n = (v) => (v == null ? null : Number(v));
    return a.p_buyer_name === p.buyer_name
      && a.p_price_basis === p.price_basis
      && n(a.p_price) === n(p.price)
      && a.p_buyer_supplies_chicks === !!p.buyer_supplies_chicks
      && n(a.p_chick_charge) === (p.buyer_supplies_chicks ? n(p.chick_charge) : null)
      && a.p_buyer_supplies_feed === !!p.buyer_supplies_feed
      && a.p_inputs_deducted === !!p.inputs_deducted
      && (a.p_notes || null) === (p.contract_notes || null);
  }

  set({});
  return { set, read, sameAs, buyerFeeds: () => q('kFeed').checked };
}
