'use strict';

let session = { user: null };
let authMode = 'login';
let catalog = { stations: [], packages: [], rates: [] };
let selectedStation = '';
let selectedGrade = '';
let selectedPackage = '';
let selectedMode = 'fixed';
let currentView = 'home';
let setupRequired = false;
let setupChecked = false;
let selectionVersion = 0;
let historyVersion = 0;
let analyticsVersion = 0;
let reportVersion = 0;
let historyCursor = null;
let receiptVersion = 0;
let displayedReceiptId = null;
let pendingCheckout = false;
const message = document.querySelector('#message');

async function api(url, options = {}) {
  const headers = { ...options.headers };
  if (options.body) headers['Content-Type'] = 'application/json';
  if (session.csrfToken) headers['X-CSRF-Token'] = session.csrfToken;
  const response = await fetch(url, { ...options, headers });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Request failed.');
  return data;
}

function showMessage(text, error = false) {
  message.textContent = text;
  message.classList.toggle('error', error);
}

const views = { setup: 'view-setup', home: 'view-home', about: 'view-about', contact: 'view-contact', buy: 'view-buy', payment: 'view-payment', history: 'view-history', account: 'view-account', attendant: 'view-attendant', manager: 'view-manager', 'admin-login': 'view-admin-login', admin: 'admin', reports: 'view-reports', loyalty: 'view-loyalty', 'catalog-admin': 'view-catalog-admin', staff: 'view-staff', refunds: 'view-refunds', audit: 'view-audit' };

function isAdminLoginPath() {
  return location.pathname === '/admin' || location.pathname === '/admin/login';
}

function renderView(focus = false) {
  if (!setupChecked) return;
  if (setupRequired) {
    currentView = 'setup';
    for (const [name, id] of Object.entries(views)) document.getElementById(id).hidden = name !== 'setup';
    document.querySelector('.side-nav').hidden = true;
    document.querySelector('#account').replaceChildren();
    document.querySelector('.app-shell').classList.add('guest');
    if (focus) document.querySelector('#setup-admin-form [name="fullName"]').focus({ preventScroll: true });
    return;
  }
  let view = location.hash.slice(1) || (isAdminLoginPath() ? 'admin-login' : 'home');
  if (!Object.hasOwn(views, view)) view = 'home';
  const isAdmin = session.user && session.user.role === 'admin';
  const isManager = session.user && session.user.role === 'manager';
  const adminViews = ['admin', 'reports', 'loyalty', 'catalog-admin', 'staff', 'refunds', 'audit'];
  if (adminViews.includes(view) && !isAdmin) view = 'account';
  const isAttendant = session.user && session.user.role === 'attendant';
  if (isAttendant && !['attendant', 'account', 'about', 'contact'].includes(view)) view = 'attendant';
  if (isManager && !['manager', 'account', 'about', 'contact'].includes(view)) view = 'manager';
  if (isAdmin && ![...adminViews, 'account', 'about', 'contact'].includes(view)) view = 'admin';
  if (isAdmin && isAdminLoginPath()) {
    view = 'admin';
    history.replaceState(null, '', '/#admin');
  }
  if (!isAttendant && view === 'attendant') view = 'account';
  if (!isManager && view === 'manager') view = 'account';
  if (location.hash.slice(1) !== view && location.hash) history.replaceState(null, '', `#${view}`);
  if (currentView === 'history' && view !== 'history') clearReceipt();
  currentView = view;
  for (const [name, id] of Object.entries(views)) document.getElementById(id).hidden = name !== view;
  for (const link of document.querySelectorAll('.side-nav [data-view]')) {
    if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (focus) {
    const heading = [...document.querySelectorAll(`#${views[view]} h1, #${views[view]} h2`)]
      .find((element) => element.getClientRects().length > 0);
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    window.scrollTo({ top: 0 });
  }
}

window.addEventListener('hashchange', () => {
  if (pendingCheckout && location.hash.slice(1) !== 'account') pendingCheckout = false;
  if (location.hash.slice(1) !== 'attendant') stopTestCamera();
  showMessage('');
  renderView(true);
  if (currentView === 'history' && session.user && session.user.role === 'customer') {
    loadHistory();
    loadCustomerLoyalty();
  }
  if (currentView === 'reports' && session.user && session.user.role === 'admin') loadAdminReport();
  if (currentView === 'admin' && session.user && session.user.role === 'admin') loadAdminDashboard();
});

function clearPreview() {
  document.querySelector('#review').hidden = true;
  document.querySelector('#payment-empty').hidden = false;
  for (const input of document.querySelectorAll('input[name="payment"]')) input.checked = false;
}

function card(title, detail) {
  const element = document.createElement('div');
  element.className = 'card';
  const heading = document.createElement('strong');
  heading.textContent = title;
  const description = document.createElement('span');
  description.textContent = detail;
  element.append(heading, description);
  return element;
}

async function refreshCatalog() {
  catalog = await api('/api/catalog');
  if (!catalog.stations.some((station) => station.id === selectedStation)) {
    selectedStation = !selectedStation && catalog.stations.length === 1 ? catalog.stations[0].id : '';
  }
  if (!gradeNames().includes(selectedGrade)) selectedGrade = '';
  if (!catalog.packages.some((item) => item.id === selectedPackage && item.grade.toLowerCase() === selectedGrade.toLowerCase())) selectedPackage = '';
  renderCatalog();
  clearPreview();
}

function priceText(item) {
  if (item.price_tambala !== null) return FuelMath.formatMoney(item.price_tambala);
  const rate = catalog.rates.find((entry) => entry.grade === item.grade.toLowerCase());
  return rate ? `${FuelMath.formatMoney(BigInt(rate.price_tambala) * BigInt(item.litres))} (estimated)` : 'Price pending';
}

function validityText(item) {
  return item.validity_hours === null ? 'Validity pending' : `${item.validity_hours} hours`;
}

function choice(name, value, title, detail, selected) {
  const label = document.createElement('label');
  label.className = 'card choice';
  const input = document.createElement('input');
  input.type = 'radio';
  input.name = name;
  input.value = value;
  input.checked = value === selected;
  const text = document.createElement('span');
  const heading = document.createElement('strong');
  heading.textContent = title;
  text.append(heading);
  if (detail) {
    const description = document.createElement('span');
    description.textContent = detail;
    text.append(description);
  }
  label.append(input, text);
  return label;
}

function gradeNames() {
  const grades = new Map();
  for (const item of catalog.packages) grades.set(item.grade.toLowerCase(), item.grade);
  for (const rate of catalog.rates) {
    if (!grades.has(rate.grade)) grades.set(rate.grade, rate.grade[0].toUpperCase() + rate.grade.slice(1));
  }
  return [...grades.values()];
}

function currentRate() {
  return catalog.rates.find((item) => item.grade === selectedGrade.toLowerCase());
}

function updateEstimate() {
  const amount = document.querySelector('#custom-amount').value.trim();
  const rate = currentRate();
  const result = FuelMath.estimate(amount, rate ? rate.price_tambala : null);
  const estimate = document.querySelector('#custom-estimate');
  if (!selectedGrade) estimate.textContent = 'Choose a fuel type first.';
  else if (!rate) estimate.textContent = 'Price per litre is not configured for this fuel type.';
  else if (!amount) estimate.textContent = `Price per litre: ${FuelMath.formatMoney(rate.price_tambala)}. Enter an amount to estimate litres.`;
  else if (result.error) estimate.textContent = result.error;
  else estimate.textContent = `Estimated ${result.litres} L at ${FuelMath.formatMoney(rate.price_tambala)} per litre.`;
  document.querySelector('#review-button').disabled = !selectedStation || !selectedGrade ||
    (selectedMode === 'fixed' ? !selectedPackage : Boolean(result.error));
  return result;
}

function renderCatalog() {
  const stations = document.querySelector('#stations');
  const grades = document.querySelector('#grades');
  const packages = document.querySelector('#packages');
  document.querySelector('#home-station-details').textContent = catalog.stations.length
    ? `Configured pilot ${catalog.stations.length === 1 ? 'station' : 'stations'}: ${catalog.stations.map((station) => station.name).join(', ')}.`
    : 'No active pilot stations are configured yet.';
  document.querySelector('#contact-station-details').textContent = catalog.stations.length
    ? catalog.stations.map((station) => `${station.name} · ${station.location}`).join('; ')
    : 'No active pilot stations are currently listed.';
  stations.replaceChildren(...catalog.stations.map((station) => choice('station', station.id, station.name, `${station.location} · ${station.code}`, selectedStation)));
  const availableGrades = gradeNames();
  grades.replaceChildren(...availableGrades.map((grade) => choice('grade', grade, grade, '', selectedGrade)));
  const matchingPackages = catalog.packages.filter((item) => item.grade.toLowerCase() === selectedGrade.toLowerCase());
  packages.replaceChildren(...matchingPackages.map((item) => choice('package', item.id, `${item.name} · ${item.litres} L`, `${priceText(item)} · ${validityText(item)}`, selectedPackage)));
  if (!catalog.stations.length) stations.append(card('No stations configured', 'Please check back later.'));
  if (!availableGrades.length) grades.append(card('No fuel types configured', 'Please check back later.'));
  if (!selectedGrade) packages.append(card('Choose a fuel type', 'Select petrol or diesel to see its packages.'));
  else if (!matchingPackages.length) packages.append(card('No packages available', 'Please check back later.'));
  document.querySelector('#fixed-selection').hidden = selectedMode !== 'fixed';
  document.querySelector('#custom-selection').hidden = selectedMode !== 'custom';
  updateEstimate();
}

document.querySelector('#selection-form').addEventListener('change', (event) => {
  const input = event.target;
  if (input.name === 'station') selectedStation = input.value;
  if (input.name === 'grade') {
    selectedGrade = input.value;
    selectedPackage = '';
  }
  if (input.name === 'package') selectedPackage = input.value;
  if (input.name === 'mode') selectedMode = input.value;
  if (input.name === 'amount') return;
  selectionVersion++;
  clearPreview();
  renderCatalog();
  const replacement = [...document.querySelectorAll('#selection-form input')].find(
    (element) => element.name === input.name && element.value === input.value
  );
  if (replacement) replacement.focus();
});

document.querySelector('#custom-amount').addEventListener('input', () => {
  selectionVersion++;
  clearPreview();
  updateEstimate();
});

async function reviewSelection(expectedView) {
  const version = selectionVersion;
  try {
    await refreshCatalog();
    if (version !== selectionVersion || currentView !== expectedView) return;
    const station = catalog.stations.find((item) => item.id === selectedStation);
    const fuelPackage = catalog.packages.find((item) => item.id === selectedPackage && item.grade.toLowerCase() === selectedGrade.toLowerCase());
    const rate = currentRate();
    const estimate = updateEstimate();
    if (!station || !selectedGrade || (selectedMode === 'fixed' ? !fuelPackage : !rate || estimate.error)) {
      showMessage('Your selection is no longer available. Please choose again.', true);
      return;
    }
    if (!session.user) {
      pendingCheckout = true;
      authMode = 'register';
      renderSession();
      location.hash = 'account';
      return;
    }
    if (session.user.role !== 'customer') {
      showMessage('A customer account is required to continue.', true);
      return;
    }
    const rows = [
      ['Station', station.name],
      ['Fuel type', selectedGrade],
      ...(selectedMode === 'fixed'
        ? [['Package', `${fuelPackage.name} · ${fuelPackage.litres} L`], ['Total', priceText(fuelPackage)], ['Voucher validity', validityText(fuelPackage)]]
        : [['Amount', FuelMath.formatMoney(estimate.tambala)], ['Price per litre', FuelMath.formatMoney(rate.price_tambala)], ['Estimated litres', `${estimate.litres} L`], ['Voucher validity', 'Pending']])
    ];
    const details = document.querySelector('#review-details');
    details.replaceChildren(...rows.map(([label, value]) => {
      const row = document.createElement('div');
      const term = document.createElement('dt');
      const description = document.createElement('dd');
      term.textContent = label;
      description.textContent = value;
      row.append(term, description);
      return row;
    }));
    showMessage('');
    document.querySelector('#payment-empty').hidden = true;
    document.querySelector('#review').hidden = false;
    location.hash = 'payment';
  } catch (error) {
    if (version === selectionVersion && currentView === expectedView) {
      clearPreview();
      showMessage(error.message, true);
    }
  }
}

document.querySelector('#selection-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  await reviewSelection('buy');
});

async function refreshAdmin() {
  if (!session.user || session.user.role !== 'admin') return;
  const version = historyVersion;
  const data = await api('/api/admin/catalog');
  if (version !== historyVersion) return;
  const stationSelect = document.querySelector('#staff-form [name="stationId"]');
  const selected = stationSelect.value;
  stationSelect.replaceChildren(...data.stations.map((station) => {
    const option = document.createElement('option');
    option.value = station.id;
    option.textContent = `${station.name}${station.active ? '' : ' (inactive)'}`;
    return option;
  }));
  if (data.stations.some((station) => station.id === selected)) stationSelect.value = selected;
  const items = document.querySelector('#admin-items');
  items.replaceChildren();
  for (const [type, records, formId] of [['station', data.stations, 'station-form'], ['package', data.packages, 'package-form']]) {
    for (const record of records) {
      const label = type === 'package' ? `${record.name} · ${record.litres} L · ${record.grade}` : `${record.name} (station)`;
      const element = card(label, record.active ? 'Active' : 'Inactive');
      element.classList.add('admin-item');
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'secondary';
      edit.textContent = 'Edit';
      edit.addEventListener('click', () => {
        const form = document.getElementById(formId);
        form.dataset.id = record.id;
        const fields = type === 'station'
          ? { code: record.code, name: record.name, location: record.location }
          : { name: record.name, grade: record.grade, litres: record.litres, priceTambala: record.price_tambala, validityHours: record.validity_hours };
        for (const [key, value] of Object.entries(fields)) form.elements.namedItem(key).value = value === null ? '' : value;
        form.elements.namedItem('active').checked = record.active;
        form.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
      const actions = document.createElement('div');
      actions.className = 'item-actions';
      actions.append(edit);
      if (type === 'package') {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'secondary';
        toggle.textContent = record.active ? 'Remove from sale' : 'Restore';
        toggle.addEventListener('click', async () => {
          if (!window.confirm(`${record.active ? 'Remove from sale' : 'Restore'} "${label}"?`)) return;
          toggle.disabled = true;
          try {
            await api(`/api/admin/packages/${encodeURIComponent(record.id)}/availability`, {
              method: 'PUT', body: JSON.stringify({ active: !record.active })
            });
            showMessage(record.active ? 'Package removed from sale. It can be restored.' : 'Package restored.');
            try { await Promise.all([refreshCatalog(), refreshAdmin()]); } catch (error) { showMessage(`Package updated, but refresh failed: ${error.message}`, true); }
          } catch (error) { showMessage(error.message, true); }
          finally { toggle.disabled = false; }
        });
        actions.append(toggle);
      }
      element.append(actions);
      items.append(element);
    }
  }
  if (!items.children.length) items.append(card('No catalogue items yet', 'Add a station or package above.'));
}

function formatLitres(millilitres) {
  const value = BigInt(millilitres);
  return `${value / 1000n}.${(value % 1000n).toString().padStart(3, '0')} L`;
}

function formatDate(value) {
  return new Date(value).toLocaleString('en-MW', { dateStyle: 'medium', timeStyle: 'short' });
}

async function loadCustomerLoyalty() {
  const version = historyVersion;
  const container = document.querySelector('#customer-loyalty');
  container.replaceChildren(card('Loading loyalty progress', 'Checking matched paid orders...'));
  try {
    const data = await api('/api/customer/loyalty');
    if (version !== historyVersion || !session.user || session.user.role !== 'customer') return;
    const progress = Number(data.points_into_target) / Number(data.program.threshold_points) * 100;
    const status = card(`${data.points_balance} points · ${data.rewards_reached} reward targets reached`,
      `${data.points_to_next} points to the next ${formatLitres(data.program.reward_litres_milli)} reward target.`);
    const bar = document.createElement('div');
    bar.className = 'loyalty-progress-track';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', 'Progress toward next loyalty reward');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', String(data.program.threshold_points));
    bar.setAttribute('aria-valuenow', data.points_into_target);
    const fill = document.createElement('div');
    fill.className = 'loyalty-progress-fill';
    fill.style.width = `${Math.max(0, Math.min(100, progress))}%`;
    bar.append(fill);
    const disabled = document.createElement('button');
    disabled.type = 'button';
    disabled.disabled = true;
    disabled.textContent = 'Reward claims are not available yet';
    container.replaceChildren(status, bar, disabled);
    if (!data.program.active) container.prepend(card('Program currently inactive', 'Points remain visible, but no new points are earned while the program is inactive.'));
  } catch (error) {
    if (version === historyVersion) container.replaceChildren(card('Unable to load loyalty progress', error.message));
  }
}

function clearReceipt() {
  receiptVersion++;
  displayedReceiptId = null;
  document.querySelector('#receipt').hidden = true;
  document.querySelector('#receipt-content').replaceChildren();
}

async function loadHistory(before = null) {
  const version = historyVersion;
  const status = document.querySelector('#history-status');
  const more = document.querySelector('#history-more');
  more.disabled = true;
  status.textContent = 'Loading transactions…';
  try {
    const data = await api(`/api/customer/history${before ? `?before=${encodeURIComponent(before)}` : ''}`);
    if (version !== historyVersion) return;
    const list = document.querySelector('#history-list');
    if (!before) list.replaceChildren();
    for (const order of data.orders) {
      const element = card(
        `${order.reference} · ${order.status.replaceAll('_', ' ')}`,
        `${formatDate(order.created_at)} · ${order.station_name} · ${order.fuel_grade} · ${formatLitres(order.litres_milli)} · ${FuelMath.formatMoney(order.total_tambala)}${order.voucher_status ? ` · Voucher ${order.voucher_status}` : ''}`
      );
      element.classList.add('history-item');
      if (order.receipt_available) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary';
        button.textContent = 'View receipt & voucher';
        button.addEventListener('click', () => showReceipt(order.id));
        element.append(button);
      }
      list.append(element);
    }
    historyCursor = data.nextBefore;
    more.hidden = !historyCursor;
    status.textContent = !list.children.length ? 'No transactions yet. Completed purchases will appear here.' : '';
  } catch (error) {
    if (version === historyVersion) status.textContent = `Unable to load transactions: ${error.message}`;
  } finally {
    if (version === historyVersion) more.disabled = false;
  }
}

async function showReceipt(id, scroll = true) {
  const version = historyVersion;
  const status = document.querySelector('#history-status');
  clearReceipt();
  const requestVersion = receiptVersion;
  status.textContent = 'Loading receipt…';
  try {
    const { receipt } = await api(`/api/customer/history/${encodeURIComponent(id)}/receipt`);
    if (version !== historyVersion || requestVersion !== receiptVersion) return;
    const rows = [
      ['Order reference', receipt.reference],
      ['Paid at', formatDate(receipt.paid_at)],
      ['Station', receipt.station_name],
      ['Fuel', receipt.fuel_grade],
      ['Package', receipt.package_name],
      ['Litres', formatLitres(receipt.litres_milli)],
      ['Total paid', FuelMath.formatMoney(receipt.total_tambala)],
      ...(receipt.refund_recorded_at ? [['Refund', `Full external refund recorded ${formatDate(receipt.refund_recorded_at)}`]] : []),
      ['Payment method', receipt.payment_method],
      ['Voucher reference', receipt.voucher_reference],
      ['Voucher status', receipt.voucher_status],
      ['Expires', formatDate(receipt.expires_at)]
    ];
    const details = document.createElement('dl');
    for (const [label, value] of rows) {
      const row = document.createElement('div');
      const term = document.createElement('dt');
      const description = document.createElement('dd');
      term.textContent = label;
      description.textContent = value;
      row.append(term, description);
      details.append(row);
    }
    const content = document.querySelector('#receipt-content');
    content.append(details);
    if (receipt.qrImage && receipt.pin) {
      const image = document.createElement('img');
      image.className = 'voucher-qr';
      image.src = receipt.qrImage;
      image.alt = 'Fuel voucher QR code';
      const pin = document.createElement('p');
      pin.className = 'voucher-pin';
      pin.textContent = `Backup PIN: ${receipt.pin}`;
      content.append(image, pin);
    } else {
      const note = document.createElement('p');
      note.textContent = 'This voucher cannot be presented for redemption.';
      content.append(note);
    }
    status.textContent = '';
    displayedReceiptId = id;
    document.querySelector('#receipt').hidden = false;
    if (scroll) document.querySelector('#receipt').scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch (error) {
    if (version === historyVersion && requestVersion === receiptVersion) status.textContent = `Unable to load receipt: ${error.message}`;
  }
}

document.querySelector('#history-more').addEventListener('click', () => {
  if (historyCursor) loadHistory(historyCursor);
});
document.querySelector('#receipt-close').addEventListener('click', clearReceipt);
document.querySelector('#receipt-print').addEventListener('click', () => {
  document.body.classList.add('printing-receipt');
  window.print();
});
window.addEventListener('afterprint', () => document.body.classList.remove('printing-receipt'));

async function loadAttendantStation() {
  const version = historyVersion;
  const element = document.querySelector('#attendant-station');
  element.textContent = 'Loading assigned station…';
  try {
    const data = await api('/api/attendant/station');
    if (version === historyVersion) {
      element.textContent = `${data.station.name} · ${data.station.location} · ${data.station.code}`;
      document.querySelector('#test-attendant').hidden = !data.testRedemption;
      if (data.testRedemption) await loadTestReservations('attendant');
    }
  } catch (error) {
    if (version === historyVersion) element.textContent = `Unable to access assigned station: ${error.message}`;
  }
}

async function loadManagerDashboard() {
  const version = historyVersion;
  try {
    const data = await api('/api/management/manager/dashboard');
    if (version !== historyVersion) return;
    document.querySelector('#manager-station').textContent = `${data.station.name} · ${data.station.location} · ${data.station.code}`;
    document.querySelector('#manager-summary').replaceChildren(
      card('Gross matched sales today', FuelMath.formatMoney(data.salesToday.gross_tambala)),
      card('Paid orders today', data.salesToday.count),
      card('Redemptions today', data.redemptionsToday.count),
      card('Litres recorded today', formatLitres(data.redemptionsToday.litres_milli))
    );
    const statuses = document.querySelector('#manager-vouchers');
    statuses.replaceChildren(...data.voucherStatuses.map((item) => card(item.status, `${item.count} vouchers`)));
    if (!statuses.children.length) statuses.append(card('No vouchers', 'There are no recorded vouchers at this station.'));
    const activity = document.querySelector('#manager-activity');
    activity.replaceChildren(...data.activity.map((item) => card(item.attendant_name, `${formatDate(item.redeemed_at)} · ${item.voucher_reference} · ${formatLitres(item.litres_milli)}`)));
    if (!activity.children.length) activity.append(card('No recorded redemptions', 'There is no attendant redemption activity to show.'));
    document.querySelector('#test-manager').hidden = !data.testRedemption;
    if (data.testRedemption) await loadTestReservations('manager');
  } catch (error) {
    if (version === historyVersion) {
      document.querySelector('#manager-station').textContent = `Unable to load dashboard: ${error.message}`;
      for (const id of ['manager-summary', 'manager-vouchers', 'manager-activity']) document.getElementById(id).replaceChildren();
    }
  }
}

function chart(container, days, field, format, color = '') {
  const max = Math.max(0, ...days.map((day) => Number(day[field] || 0)));
  container.replaceChildren(...days.map((day) => {
    const row = document.createElement('div');
    row.className = 'chart-row';
    const label = document.createElement('span');
    label.textContent = day.day.slice(5);
    const track = document.createElement('div');
    track.className = 'chart-track';
    track.setAttribute('aria-hidden', 'true');
    const bar = document.createElement('div');
    bar.className = `chart-bar ${color}`;
    bar.style.width = max > 0 && day[field] !== null ? `${Number(day[field]) / max * 100}%` : '0%';
    track.append(bar);
    const value = document.createElement('span');
    value.className = 'chart-value';
    value.textContent = day[field] === null ? 'Not recorded' : format(day[field]);
    row.append(label, track, value);
    return row;
  }));
}

function renderAdminForecast(fuel) {
  const container = document.querySelector('#admin-forecast');
  const items = fuel.stations.flatMap((station) => station.grades.map((item) => ({ station, ...item })));
  if (!items.length) {
    container.replaceChildren(card('No participating stations', 'Add an active station and enter stock and usage records to produce forecasts.'));
    return;
  }
  const dayCounts = items.map(({ forecast }) => forecast.estimatedEmptyAt
    ? Math.max(0, (new Date(forecast.estimatedEmptyAt).getTime() - Date.now()) / 86400000)
    : null).filter((value) => value !== null);
  const maxDays = Math.min(365, Math.max(1, ...dayCounts));
  const reasons = {
    no_stock: 'No stock reading',
    stale_stock: 'Stock reading is older than 24 hours',
    zero_stock: 'Stock reading is 0 L',
    insufficient_usage: 'At least 3 completed usage days are needed',
    zero_usage: 'Recorded average usage is 0 L',
    beyond_horizon: 'Estimated duration exceeds 10 years'
  };
  container.replaceChildren(...items.map(({ station, grade, stock, forecast }) => {
    const tile = document.createElement('div');
    tile.className = 'card forecast-tile';
    const title = document.createElement('strong');
    title.textContent = `${station.name} · ${grade}`;
    const detail = document.createElement('span');
    const daysRemaining = forecast.estimatedEmptyAt
      ? Math.max(0, (new Date(forecast.estimatedEmptyAt).getTime() - Date.now()) / 86400000)
      : null;
    const stockText = stock ? `${formatLitres(stock.litres_milli)} measured ${malawiDate(stock.measured_at)} Malawi time` : 'No stock reading recorded';
    const estimateText = daysRemaining === null
      ? `No estimate: ${reasons[forecast.reason] || 'Forecast unavailable'}.`
      : `Estimated empty in ${daysRemaining < 1 ? `${(daysRemaining * 24).toFixed(1)} hours` : `${daysRemaining.toFixed(1)} days`} (${malawiDate(forecast.estimatedEmptyAt)} Malawi time).`;
    detail.textContent = `${stockText}. ${forecast.sampleDays} of 7 usage days recorded. ${estimateText}`;
    const track = document.createElement('div');
    track.className = 'chart-track forecast-track';
    track.setAttribute('aria-hidden', 'true');
    const bar = document.createElement('div');
    bar.className = `chart-bar ${grade}`;
    bar.style.width = daysRemaining === null ? '0%' : `${Math.max(1, Math.min(100, daysRemaining / maxDays * 100))}%`;
    track.append(bar);
    tile.append(title, detail, track);
    return tile;
  }));
}

async function loadAdminDashboard() {
  if (!session.user || session.user.role !== 'admin') return;
  const version = historyVersion;
  try {
    const data = await api('/api/management/admin/dashboard');
    if (version !== historyVersion) return;
    document.querySelector('#admin-summary').replaceChildren(
      card('Active prepaid vouchers', `${data.prepaidOrders.length} matched vouchers with active, unexpired payment records.`),
      card('Currently reserved', `${data.prepaidOrders.filter((item) => item.voucher_state === 'reserved').length} vouchers with stored reservation records.`),
      card('Participating stations', `${data.fuel.stations.length} active stations included in the forecast.`),
      card('Customers with loyalty points', `${data.loyalty.progress.length} customers with points from matched, confirmed paid orders.`)
    );
    const prepaid = document.querySelector('#admin-prepaid');
    prepaid.replaceChildren(...data.prepaidOrders.map((item) => card(
      `${item.order_reference} · ${item.voucher_state}`,
      `${item.customer_name} · ${item.station_name} · ${item.fuel_grade} · ${formatLitres(item.litres_milli)} · ${FuelMath.formatMoney(item.total_tambala)} · Payment ${item.provider}:${item.provider_reference} · Voucher ${item.voucher_reference} · Expires ${formatDate(item.expires_at)}${item.reserved_by ? ` · Reserved by ${item.reserved_by}` : ''}`
    )));
    if (!prepaid.children.length) prepaid.append(card('No prepaid vouchers awaiting redemption', 'No matching active, unexpired vouchers are currently stored.'));
    renderAdminForecast(data.fuel);
    const from = document.querySelector('#report-form [name="from"]');
    const to = document.querySelector('#report-form [name="to"]');
    if (!from.value) from.value = data.reportRange.from;
    if (!to.value) to.value = data.reportRange.to;
    renderLoyaltyProgram(data.loyalty);
    if (currentView === 'reports') loadAdminReport();
  } catch (error) {
    document.querySelector('#admin-summary').replaceChildren(card('Unable to load system overview', error.message));
  }
}

function renderLoyaltyProgram(data) {
  const form = document.querySelector('#loyalty-form');
  const program = data.program;
  form.elements.namedItem('active').checked = Boolean(program.active);
  form.elements.namedItem('pointsPerLitre').value = program.points_per_litre;
  form.elements.namedItem('thresholdPoints').value = program.threshold_points;
  form.elements.namedItem('rewardLitres').value = (Number(program.reward_litres_milli) / 1000).toString();
  const list = document.querySelector('#loyalty-progress');
  list.replaceChildren(...data.progress.map((customer) => card(
    `${customer.full_name} · ${customer.points_balance} points`,
    `${customer.rewards_reached} reward targets reached · ${customer.points_into_target} points toward the next target`
  )));
  if (!list.children.length) list.append(card('No earned loyalty points yet', 'Points will appear when matched, confirmed paid-order records exist.'));
  document.querySelector('#loyalty-status').textContent = `Current rule: ${program.active ? 'active' : 'inactive'} · ${program.points_per_litre} points per litre · ${program.threshold_points} points for ${formatLitres(program.reward_litres_milli)}. Reward claims are disabled.`;
}

async function loadAdminReport() {
  if (!session.user || session.user.role !== 'admin') return;
  const form = document.querySelector('#report-form');
  const from = form.elements.namedItem('from').value;
  const to = form.elements.namedItem('to').value;
  if (!from || !to) return;
  const version = ++reportVersion;
  const status = document.querySelector('#report-status');
  status.textContent = 'Loading report...';
  document.querySelector('#report-exports').hidden = true;
  try {
    const data = await api(`/api/management/admin/reports?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    if (version !== reportVersion || currentView !== 'reports') return;
    const summary = data.summary;
    document.querySelector('#report-summary').replaceChildren(
      card('Matched paid orders', String(summary.paid_orders)),
      card('Matched payment records', FuelMath.formatMoney(summary.matched_gross_tambala)),
      card('Prepaid fuel volume', formatLitres(summary.prepaid_litres_milli)),
      card('Currently reserved', String(summary.currently_reserved)),
      card('Recorded redemptions', `${summary.redemptions} · ${formatLitres(summary.redeemed_litres_milli)}`),
      card('Externally recorded refunds', `${summary.externally_recorded_refunds} · ${FuelMath.formatMoney(summary.refunds_tambala)}`),
      card('Manager-entered usage', String(summary.manager_usage_entries)),
      card('Audit events', String(summary.audit_events))
    );
    status.textContent = `Report loaded for ${data.from} to ${data.to}. Payment-provider settlement is not connected.`;
    document.querySelector('#report-exports').hidden = false;
  } catch (error) {
    if (version === reportVersion) {
      status.textContent = `Unable to load report: ${error.message}`;
      document.querySelector('#report-summary').replaceChildren();
    }
  }
}

function malawiDate(value) {
  return new Date(value).toLocaleString('en-MW', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Blantyre' });
}

async function loadManagerAnalytics() {
  const version = historyVersion;
  const requestVersion = ++analyticsVersion;
  const status = document.querySelector('#manager-analytics-status');
  try {
    const data = await api('/api/manager-analytics');
    if (version !== historyVersion || requestVersion !== analyticsVersion) return;
    status.textContent = '';
    chart(document.querySelector('#manager-sales-chart'), data.days, 'gross_tambala', FuelMath.formatMoney);
    chart(document.querySelector('#manager-redemptions-chart'), data.days, 'redeemed_litres_milli', formatLitres);
    const usage = document.querySelector('#manager-usage-chart');
    usage.className = 'usage-charts';
    usage.replaceChildren(...['petrol', 'diesel'].map((grade) => {
      const section = document.createElement('section');
      const heading = document.createElement('h4');
      heading.textContent = grade === 'petrol' ? 'Petrol' : 'Diesel';
      const rows = document.createElement('div');
      chart(rows, data.days, `${grade}_litres_milli`, formatLitres, grade);
      section.append(heading, rows);
      return section;
    }));
    const explanations = {
      no_stock: 'Record a current tank reading to start.',
      stale_stock: 'Tank reading is over 24 hours old. Record a fresh measurement.',
      zero_stock: 'The last reading was 0 L; check the tank before taking action.',
      insufficient_usage: 'At least 3 recorded completed days are needed.',
      zero_usage: 'Average recorded usage is zero; an empty date cannot be estimated.',
      beyond_horizon: 'Estimated duration exceeds 10 years; no date is shown.'
    };
    const forecasts = document.querySelector('#manager-forecast');
    forecasts.replaceChildren(...data.grades.map(({ grade, stock, forecast }) => {
      const name = grade === 'petrol' ? 'Petrol' : 'Diesel';
      const measured = stock ? `Last measured ${formatLitres(stock.litres_milli)} at ${malawiDate(stock.measured_at)} Malawi time. ` : '';
      const average = forecast.averageMilli === null ? '' : `Average ${(forecast.averageMilli / 1000).toFixed(6)} L per recorded day. `;
      const remainingHours = forecast.estimatedEmptyAt ? (new Date(forecast.estimatedEmptyAt).getTime() - Date.now()) / 3600000 : 0;
      const estimate = forecast.estimatedEmptyAt
        ? `${remainingHours <= 0 ? 'Estimated empty time has passed' : `Estimated duration: ${remainingHours < 0.1 ? 'less than 0.1 hours' : remainingHours < 48 ? `${remainingHours.toFixed(1)} hours` : `${(remainingHours / 24).toFixed(1)} days`}; estimated empty`}: ${malawiDate(forecast.estimatedEmptyAt)} Malawi time.`
        : explanations[forecast.reason];
      return card(name, `${measured}${forecast.sampleDays} of 7 days recorded. ${average}${estimate}`);
    }));
    const input = document.querySelector('#usage-form [name="date"]');
    input.min = data.days[0].day;
    input.max = data.days[data.days.length - 1].day;
    if (!input.value) input.value = input.max;
  } catch (error) {
    if (version === historyVersion && requestVersion === analyticsVersion) {
      status.textContent = `Unable to load station insights: ${error.message}`;
      for (const id of ['manager-sales-chart', 'manager-redemptions-chart', 'manager-usage-chart', 'manager-forecast']) document.getElementById(id).replaceChildren();
    }
  }
}

for (const [selector, endpoint] of [['#stock-form', 'stock'], ['#usage-form', 'usage']]) {
  document.querySelector(selector).addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      const result = await api(`/api/manager-analytics/${endpoint}`, {
        method: 'PUT', body: JSON.stringify(Object.fromEntries(new FormData(form)))
      });
      form.elements.namedItem('litres').value = '';
      showMessage(result.message);
      await loadManagerAnalytics();
    } catch (error) { showMessage(error.message, true); }
    finally { button.disabled = false; }
  });
}

async function loadTestReservations(role) {
  const version = historyVersion;
  const { reservations } = await api(`/api/test-redemption/${role}/reservations`);
  if (version !== historyVersion) return;
  const list = document.querySelector(`#test-${role}-reservations`);
  list.replaceChildren();
  for (const reservation of reservations) {
    const item = card(`${reservation.reference} · ${reservation.fuel_grade} · ${formatLitres(reservation.litres_milli)}`,
      `${reservation.attendant_name ? `${reservation.attendant_name} · ` : ''}Reserved ${formatDate(reservation.created_at)}`);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = role === 'attendant' ? 'Confirm test redemption' : 'Release test reservation';
    button.addEventListener('click', async () => {
      const body = {};
      if (role === 'attendant') {
        if (!window.confirm('Record this synthetic voucher as redeemed? Never dispense real fuel.')) return;
        body.confirmedDispensed = true;
      } else {
        if (!window.confirm('Have you confirmed that no fuel was dispensed?')) return;
        const reason = window.prompt('Reason for releasing this reservation (at least 5 characters):');
        if (reason === null) return;
        body.reason = reason;
        body.confirmedNoFuel = true;
      }
      button.disabled = true;
      try {
        const action = role === 'attendant' ? 'confirm' : 'release';
        const result = await api(`/api/test-redemption/${role}/reservations/${encodeURIComponent(reservation.id)}/${action}`, {
          method: 'POST', body: JSON.stringify(body)
        });
        showMessage(result.message);
        await loadTestReservations(role);
        if (role === 'manager') await loadManagerDashboard();
      } catch (error) { showMessage(error.message, true); }
      finally { button.disabled = false; }
    });
    item.append(button);
    list.append(item);
  }
  if (!list.children.length) list.append(card('No test reservations', 'No vouchers are currently reserved.'));
}

async function verifyTestVoucher(body) {
  const result = await api('/api/test-redemption/attendant/verify', { method: 'POST', body: JSON.stringify(body) });
  showMessage(`Test voucher ${result.reservation.reference} reserved: ${formatLitres(result.reservation.litres_milli)} ${result.reservation.fuel_grade}. Do not dispense real fuel.`);
  await loadTestReservations('attendant');
}

document.querySelector('#test-voucher-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    await verifyTestVoucher(Object.fromEntries(new FormData(form)));
    form.reset();
  } catch (error) { showMessage(error.message, true); }
  finally { button.disabled = false; }
});

let cameraStream = null;
let scanGeneration = 0;
function stopTestCamera() {
  scanGeneration++;
  if (cameraStream) cameraStream.getTracks().forEach((track) => track.stop());
  cameraStream = null;
  const video = document.querySelector('#test-camera');
  video.srcObject = null;
  video.hidden = true;
  document.querySelector('#test-stop-scan').hidden = true;
}
document.querySelector('#test-stop-scan').addEventListener('click', stopTestCamera);
document.querySelector('#test-scan').addEventListener('click', async () => {
  const status = document.querySelector('#test-scan-status');
  if (!('BarcodeDetector' in window) || !navigator.mediaDevices?.getUserMedia) {
    status.textContent = 'Camera scanning is not supported here. Use the voucher reference and PIN.';
    return;
  }
  stopTestCamera();
  const generation = scanGeneration;
  try {
    const detector = new BarcodeDetector({ formats: ['qr_code'] });
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    if (generation !== scanGeneration) { stream.getTracks().forEach((track) => track.stop()); return; }
    cameraStream = stream;
    const video = document.querySelector('#test-camera');
    video.srcObject = stream;
    video.hidden = false;
    document.querySelector('#test-stop-scan').hidden = false;
    await video.play();
    status.textContent = 'Point the camera at a test voucher QR code.';
    while (generation === scanGeneration) {
      const codes = await detector.detect(video);
      if (generation !== scanGeneration) return;
      if (codes.length) {
        stopTestCamera();
        status.textContent = '';
        await verifyTestVoucher({ qrToken: codes[0].rawValue });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  } catch (error) {
    stopTestCamera();
    status.textContent = `Scanning failed: ${error.message}. Use the reference and PIN instead.`;
  }
});

async function loadManagement() {
  if (!session.user || session.user.role !== 'admin') return;
  const version = historyVersion;
  const [overview, staff] = await Promise.all([api('/api/management/admin/overview'), api('/api/management/admin/staff')]);
  if (version !== historyVersion) return;
  const payments = document.querySelector('#admin-payments');
  payments.replaceChildren(...overview.payments.map((item) => card(
    `${item.order_reference} · ${item.status} · ${item.amount_matches ? 'amount matches' : 'AMOUNT MISMATCH'}`,
    `${item.station_name} · ${item.provider}: ${item.provider_reference} · Payment ${FuelMath.formatMoney(item.amount_tambala)} / order ${FuelMath.formatMoney(item.total_tambala)} · Voucher ${item.voucher_reference || 'not issued'}${item.voucher_status ? ` (${item.voucher_status})` : ''}`
  )));
  if (!payments.children.length) payments.append(card('No payment records', 'The payment provider is not connected.'));
  const refunds = document.querySelector('#refund-list');
  refunds.replaceChildren(...overview.refunds.map((item) => card(
    `${item.order_reference} · ${FuelMath.formatMoney(item.amount_tambala)}`,
    `${formatDate(item.recorded_at)} · External reference ${item.external_reference} · ${item.reason}`
  )));
  if (!refunds.children.length) refunds.append(card('No refunds recorded', 'Only externally completed full refunds can be recorded.'));
  const audit = document.querySelector('#audit-list');
  audit.replaceChildren(...overview.audit.map((item) => card(
    `${item.action} · ${item.subject_type} ${item.subject_id || ''}`,
    `${formatDate(item.created_at)} · ${item.actor_name || 'System'} · ${JSON.stringify(item.details)}`
  )));
  if (!audit.children.length) audit.append(card('No audit events', 'Recorded administrative changes appear here.'));
  const list = document.querySelector('#staff-list');
  list.replaceChildren();
  for (const member of staff.staff) {
    const element = card(`${member.full_name} · ${member.role}`, `${member.username} · ${member.phone} · ${member.station_name || 'Unassigned'} · ${member.active ? 'Active' : 'Inactive'}`);
    element.classList.add('admin-item');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = 'Edit';
    button.addEventListener('click', () => {
      const form = document.querySelector('#staff-form');
      form.dataset.id = member.id;
      for (const [key, value] of Object.entries({ fullName: member.full_name, phone: member.phone, username: member.username, role: member.role, stationId: member.station_id })) {
        form.elements.namedItem(key).value = value || '';
      }
      form.elements.namedItem('password').value = '';
      form.elements.namedItem('active').checked = member.active;
      form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    element.append(button);
    list.append(element);
  }
  if (!list.children.length) list.append(card('No staff accounts', 'Create a manager or attendant above.'));
}

function renderAccount(content, user) {
  const roleNames = { customer: 'Customer', attendant: 'Fuel attendant', manager: 'Station manager', admin: 'Platform administrator' };
  const quickLinks = {
    customer: [['Buy fuel', 'buy'], ['Transaction history', 'history']],
    attendant: [['Attendant portal', 'attendant']],
    manager: [['Station dashboard', 'manager']],
    admin: [['Administration', 'admin'], ['Staff accounts', 'staff'], ['Stations & packages', 'catalog-admin']]
  };
  content.innerHTML = `
    <div class="profile-heading"><div class="profile-avatar" aria-hidden="true"></div><div><p class="eyebrow">MY ACCOUNT</p><h1></h1><p class="profile-role"></p></div></div>
    <div class="profile-details"></div>
    <h2>Quick links</h2><div class="account-links"></div>
    <section class="account-security"><h2>Change password</h2>
      <form id="password-form">
        <label>Current password<input name="currentPassword" type="password" autocomplete="current-password" required></label>
        <label>New password<input name="newPassword" type="password" autocomplete="new-password" minlength="12" required></label>
        <label>Confirm new password<input name="confirmPassword" type="password" autocomplete="new-password" minlength="12" required></label>
        <p class="hint">Use at least 12 characters. Changing your password signs out your other sessions.</p>
        <button type="submit">Change password</button>
      </form>
    </section>`;
  content.querySelector('.profile-avatar').textContent = user.full_name.trim().split(/\s+/).slice(0, 2).map((part) => part[0].toUpperCase()).join('');
  content.querySelector('h1').textContent = `Welcome, ${user.full_name}`;
  content.querySelector('.profile-role').textContent = roleNames[user.role];
  const details = [
    ['Full name', user.full_name],
    ['Role', roleNames[user.role]],
    ...(user.username ? [['Username', user.username]] : []),
    ['Phone number', user.phone],
    ...(user.station_id ? [['Assigned station', user.station_name ? `${user.station_name}${user.station_active ? '' : ' (inactive)'}` : 'Unavailable']] : []),
    ['Member since', formatDate(user.created_at)]
  ];
  content.querySelector('.profile-details').replaceChildren(...details.map(([title, detail]) => card(title, detail)));
  const links = content.querySelector('.account-links');
  for (const [text, view] of quickLinks[user.role]) {
    const link = document.createElement('a');
    link.className = 'button-link secondary-link';
    link.href = `#${view}`;
    link.textContent = text;
    links.append(link);
  }
  content.querySelector('#password-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const { currentPassword, newPassword, confirmPassword } = Object.fromEntries(new FormData(form));
    if (newPassword !== confirmPassword) return showMessage('New passwords do not match.', true);
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      const result = await api('/api/account/password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) });
      form.reset();
      showMessage(result.message);
    } catch (error) { showMessage(error.message, true); }
    finally { button.disabled = false; }
  });
}

function renderSession() {
  const account = document.querySelector('#account');
  const authContent = document.querySelector('#auth-content');
  account.replaceChildren();
  historyVersion++;
  historyCursor = null;
  clearReceipt();
  document.querySelector('#history-list').replaceChildren();
  document.querySelector('#history-more').hidden = true;
  document.querySelector('#history-status').textContent = '';
  const isCustomer = session.user && session.user.role === 'customer';
  if (!isCustomer) clearPreview();
  stopTestCamera();
  document.querySelector('#test-attendant').hidden = true;
  document.querySelector('#test-manager').hidden = true;
  document.querySelector('#test-voucher-form').reset();
  document.querySelector('#test-attendant-reservations').replaceChildren();
  document.querySelector('#test-manager-reservations').replaceChildren();
  document.querySelector('.side-nav').hidden = !session.user;
  document.querySelector('.app-shell').classList.toggle('guest', !session.user);
  document.querySelector('#customer-area').hidden = !isCustomer;
  document.querySelector('#history-guest').hidden = Boolean(isCustomer);
  document.querySelector('#history-guest-message').textContent = session.user
    ? 'Transaction history is available to customer accounts.'
    : 'Sign in to see your transactions and receipts.';
  document.querySelector('#history-signin').hidden = Boolean(session.user);
  document.querySelector('#admin-nav').hidden = !session.user || session.user.role !== 'admin';
  for (const link of document.querySelectorAll('.admin-nav')) link.hidden = !session.user || session.user.role !== 'admin';
  const isAttendant = session.user && session.user.role === 'attendant';
  const isManager = session.user && session.user.role === 'manager';
  const isAdmin = session.user && session.user.role === 'admin';
  document.querySelector('#manager-nav').hidden = !isManager;
  document.querySelector('#attendant-nav').hidden = !isAttendant;
  document.querySelector('#attendant-station').textContent = '';
  for (const id of ['manager-station', 'manager-summary', 'manager-vouchers', 'manager-activity', 'admin-payments', 'admin-summary', 'admin-prepaid', 'admin-forecast', 'refund-list', 'audit-list', 'staff-list', 'loyalty-progress', 'customer-loyalty', 'report-summary']) document.getElementById(id).replaceChildren();
  for (const id of ['manager-sales-chart', 'manager-redemptions-chart', 'manager-usage-chart', 'manager-forecast', 'manager-analytics-status']) document.getElementById(id).replaceChildren();
  for (const id of ['stock-form', 'usage-form']) document.getElementById(id).reset();
  document.querySelector('#admin-items').replaceChildren();
  for (const id of ['staff-form', 'cancel-form', 'refund-form']) {
    const form = document.getElementById(id);
    form.reset();
    delete form.dataset.id;
  }
  for (const name of ['home', 'buy', 'payment', 'history']) {
    document.querySelector(`.side-nav [data-view="${name}"]`).hidden = Boolean(isAttendant || isManager || isAdmin);
  }
  document.querySelector('#home-guest-actions').hidden = Boolean(session.user);
  document.querySelector('#home-signin').hidden = Boolean(session.user);
  renderView();
  if (setupRequired) {
    account.replaceChildren();
    authContent.replaceChildren();
    return;
  }
  if (session.user) {
    const name = document.createElement('span');
    name.textContent = session.user.full_name;
    const logout = document.createElement('button');
    logout.className = 'secondary';
    logout.textContent = 'Sign out';
    logout.addEventListener('click', async () => {
      try {
        await api('/api/logout', { method: 'POST' });
        session = { user: null };
        renderSession();
        showMessage('Signed out.');
      } catch (error) { showMessage(error.message, true); }
    });
    account.append(name, logout);
    renderAccount(authContent, session.user);
    if (session.user.role === 'customer') {
      loadHistory();
      loadCustomerLoyalty();
    }
    if (isAttendant) loadAttendantStation();
    if (isManager) { loadManagerDashboard(); loadManagerAnalytics(); }
    refreshAdmin().catch((error) => showMessage(error.message, true));
    if (isAdmin) loadAdminDashboard();
    loadManagement().catch((error) => showMessage(error.message, true));
    return;
  }
  const home = document.createElement('a');
  const adminLoginPage = isAdminLoginPath();
  home.href = adminLoginPage ? '/' : '#home';
  home.className = 'button-link secondary-link';
  home.textContent = adminLoginPage ? 'Public site' : 'Home';
  account.append(home);
  if (!adminLoginPage) {
    const signIn = document.createElement('a');
    signIn.href = '#account';
    signIn.className = 'button-link secondary-link';
    signIn.textContent = 'Sign in';
    signIn.addEventListener('click', () => selectAuthMode('login'));
    account.append(signIn);
  }
  authContent.innerHTML = `
    <div class="tabs"><button class="secondary" type="button" id="login-tab">Sign in</button><button class="secondary" type="button" id="register-tab">Register</button></div>
    <h2>${authMode === 'login' ? 'Welcome back' : 'Create your account'}</h2>
    ${pendingCheckout ? '<p>Create an account or sign in to continue. Your selection is kept in this tab and will be reviewed again.</p>' : ''}
    <form id="auth-form">
      ${authMode === 'register' ? '<label>Full name<input name="fullName" autocomplete="name" maxlength="120" required></label>' : ''}
      ${authMode === 'login'
        ? '<label>Username or phone number<input name="identifier" type="text" autocomplete="username" placeholder="Username or +265..." required></label>'
        : '<label>Phone number<input name="phone" type="tel" autocomplete="tel" placeholder="+265..." required></label>'}
      <label>Password<input name="password" type="password" autocomplete="${authMode === 'login' ? 'current-password' : 'new-password'}" minlength="12" required></label>
      <button type="submit">${authMode === 'login' ? 'Sign in' : 'Create account'}</button>
    </form>`;
  document.querySelector('#login-tab').addEventListener('click', () => { authMode = 'login'; renderSession(); });
  document.querySelector('#register-tab').addEventListener('click', () => { authMode = 'register'; renderSession(); });
  document.querySelector('#auth-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const body = Object.fromEntries(new FormData(event.currentTarget));
      const result = await api(`/api/${authMode}`, { method: 'POST', body: JSON.stringify(body) });
      session = await api('/api/session');
      const resumeCheckout = pendingCheckout && session.user.role === 'customer';
      pendingCheckout = false;
      if (session.user.role === 'manager') location.hash = 'manager';
      else if (session.user.role === 'admin') location.hash = 'admin';
      else if (session.user.role === 'attendant') location.hash = 'attendant';
      renderSession();
      showMessage(result.message);
      if (resumeCheckout) await reviewSelection('account');
    } catch (error) { showMessage(error.message, true); }
  });

}

document.querySelector('#admin-login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api('/api/admin/login', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    session = await api('/api/session');
    if (!session.user || session.user.role !== 'admin') throw new Error('Administrator access required.');
    location.assign('/#admin');
  } catch (error) {
    showMessage(error.message, true);
  } finally {
    button.disabled = false;
  }
});

document.querySelector('#setup-admin-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const body = Object.fromEntries(new FormData(form));
  if (body.password !== body.confirmPassword) return showMessage('The passwords do not match.', true);
  delete body.confirmPassword;
  button.disabled = true;
  try {
    const result = await api('/api/setup/admin', { method: 'POST', body: JSON.stringify(body) });
    setupRequired = false;
    form.hidden = true;
    const success = document.querySelector('#setup-success');
    success.textContent = `${result.message} Returning to the public home page…`;
    success.hidden = false;
    window.setTimeout(() => location.assign('/'), 1200);
  } catch (error) {
    showMessage(error.message, true);
    button.disabled = false;
  }
});

function selectAuthMode(mode) {
  if (session.user) return;
  authMode = mode;
  renderSession();
  showMessage('');
}

document.querySelector('#home-signin').addEventListener('click', () => selectAuthMode('login'));
document.querySelector('#home-register').addEventListener('click', () => selectAuthMode('register'));

for (const [selector, endpoint, numeric] of [
  ['#station-form', '/api/admin/stations', []],
  ['#package-form', '/api/admin/packages', ['litres', 'priceTambala', 'validityHours']]
]) {
  document.querySelector(selector).addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const form = event.currentTarget;
      const body = Object.fromEntries(new FormData(form));
      for (const key of numeric) body[key] = Number(body[key]);
      body.active = form.elements.namedItem('active').checked;
      const id = form.dataset.id;
      await api(id ? `${endpoint}/${id}` : endpoint, { method: id ? 'PUT' : 'POST', body: JSON.stringify(body) });
      form.reset();
      delete form.dataset.id;
      await Promise.all([refreshCatalog(), refreshAdmin()]);
      showMessage('Catalogue updated.');
    } catch (error) { showMessage(error.message, true); }
  });
}

document.querySelector('#rate-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const form = event.currentTarget;
    const grade = form.elements.namedItem('grade').value;
    const priceTambala = Number(form.elements.namedItem('priceTambala').value);
    await api(`/api/admin/rates/${encodeURIComponent(grade)}`, { method: 'PUT', body: JSON.stringify({ priceTambala }) });
    form.reset();
    await refreshCatalog();
    showMessage('Price per litre updated. Fixed-package prices were not changed.');
  } catch (error) { showMessage(error.message, true); }
});

document.querySelector('#staff-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const body = Object.fromEntries(new FormData(form));
  body.active = form.elements.namedItem('active').checked;
  const id = form.dataset.id;
  try {
    await api(id ? `/api/management/admin/staff/${encodeURIComponent(id)}` : '/api/management/admin/staff',
      { method: id ? 'PUT' : 'POST', body: JSON.stringify(body) });
    form.reset();
    delete form.dataset.id;
    showMessage('Staff account saved.');
    try { await loadManagement(); } catch (error) { showMessage(`Staff account saved, but refresh failed: ${error.message}`, true); }
  } catch (error) { showMessage(error.message, true); }
});

document.querySelector('#report-form').addEventListener('submit', (event) => {
  event.preventDefault();
  loadAdminReport();
});

for (const button of document.querySelectorAll('[data-export]')) {
  button.addEventListener('click', () => {
    const form = document.querySelector('#report-form');
    const from = form.elements.namedItem('from').value;
    const to = form.elements.namedItem('to').value;
    if (!from || !to || from > to) return showMessage('Choose a valid report period before exporting.', true);
    const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000;
    if (days > 365) return showMessage('The report period cannot exceed 366 days.', true);
    const link = document.createElement('a');
    link.href = `/api/management/admin/reports/export/${encodeURIComponent(button.dataset.export)}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    link.download = `fuel-report-${from}-to-${to}`;
    document.body.append(link);
    link.click();
    link.remove();
  });
}

document.querySelector('#loyalty-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const rewardLitres = Number(form.elements.namedItem('rewardLitres').value);
  if (!Number.isFinite(rewardLitres) || rewardLitres <= 0 || rewardLitres > 10000000) {
    return showMessage('Enter a valid reward amount in litres.', true);
  }
  try {
    await api('/api/management/admin/loyalty', {
      method: 'PUT',
      body: JSON.stringify({
        active: form.elements.namedItem('active').checked,
        pointsPerLitre: Number(form.elements.namedItem('pointsPerLitre').value),
        thresholdPoints: String(form.elements.namedItem('thresholdPoints').value),
        rewardLitresMilli: String(Math.round(rewardLitres * 1000))
      })
    });
    await loadAdminDashboard();
    showMessage('Loyalty settings saved. Reward claims remain disabled.');
  } catch (error) { showMessage(error.message, true); }
});

for (const [selector, endpoint, confirmation] of [
  ['#cancel-form', '/api/management/admin/vouchers/cancel', 'confirmedUndispensed'],
  ['#refund-form', '/api/management/admin/refunds', 'confirmedExternal']
]) {
  document.querySelector(selector).addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const body = Object.fromEntries(new FormData(form));
    body[confirmation] = form.elements.namedItem(confirmation).checked;
    try {
      const result = await api(endpoint, { method: 'POST', body: JSON.stringify(body) });
      form.reset();
      showMessage(result.message);
      try { await loadManagement(); } catch (error) { showMessage(`${result.message} Refresh failed: ${error.message}`, true); }
    } catch (error) { showMessage(error.message, true); }
  });
}

for (const button of document.querySelectorAll('[data-reset]')) {
  button.addEventListener('click', () => {
    const form = document.getElementById(button.dataset.reset);
    form.reset();
    delete form.dataset.id;
  });
}

setInterval(() => {
  if (currentView === 'manager' && session.user && session.user.role === 'manager') {
    loadManagerDashboard();
    loadManagerAnalytics();
  }
  if (currentView === 'history' && session.user && session.user.role === 'customer') {
    loadHistory();
    if (displayedReceiptId) showReceipt(displayedReceiptId, false);
    loadCustomerLoyalty();
  }
  if (currentView === 'admin' && session.user && session.user.role === 'admin') {
    loadAdminDashboard();
  }
}, 30000);

Promise.all([api('/api/setup/status'), api('/api/session'), refreshCatalog()]).then(([setup, result]) => {
  setupRequired = setup.setupRequired === true;
  setupChecked = true;
  document.querySelector('#startup-loading').hidden = true;
  document.querySelector('#app-shell').hidden = false;
  document.querySelector('#app-footer').hidden = false;
  session = setupRequired ? { user: null } : result;
  renderSession();
  if (setupRequired) document.querySelector('#setup-admin-form [name="fullName"]').focus();
}).catch((error) => {
  setupChecked = true;
  document.querySelector('#startup-loading').hidden = true;
  document.querySelector('#app-shell').hidden = false;
  document.querySelector('#app-footer').hidden = false;
  renderView();
  showMessage(`Unable to check setup or load the site: ${error.message}`, true);
});
