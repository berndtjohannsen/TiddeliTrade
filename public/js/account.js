/**
 * Account display and workspace connection state.
 */
import { syncHeaderInstrument } from './onboarding.js';

export function initAccount(socket, state, setBaseEnabled, clearDealMessage, onWorkspaceConnectionChange) {
  var overviewAccount = document.getElementById('tradeOverviewAccount');
  var mainPlaceholder = document.getElementById('mainPlaceholder');
  var splashHint = document.getElementById('splashHint');

  setBaseEnabled(false);
  if (onWorkspaceConnectionChange) onWorkspaceConnectionChange(false);

  function isIgLoggedIn() {
    return state.engineStatus === 'connected' || state.engineStatus === 'running';
  }

  /** Single header badge for IG demo vs live (no duplicate on Trade Overview). */
  function applyProfileIndicator(el, profile) {
    if (!el) return;
    var isLive = profile === 'live';
    el.textContent = isLive ? 'LIVE' : 'DEMO';
    el.className = 'profile-indicator ' + (isLive ? 'profile-indicator--live' : 'profile-indicator--demo');
    el.setAttribute('role', 'status');
    el.setAttribute('aria-label', isLive ? 'Live account — real money' : 'Practice (demo) account');
    el.setAttribute(
      'data-tooltip',
      isLive ? 'Real money — trades execute on your live IG account' : 'Practice account — no real money'
    );
  }

  function updateProfileBadge() {
    var badge = document.getElementById('profileBadge');
    if (badge) {
      if (!isIgLoggedIn()) {
        badge.classList.add('hidden');
        badge.removeAttribute('data-tooltip');
      } else {
        applyProfileIndicator(badge, state.activeProfile || 'demo');
        badge.classList.remove('hidden');
      }
    }
    var dealLiveWarn = document.getElementById('dealLiveWarning');
    if (dealLiveWarn) {
      if (state.activeProfile === 'live') dealLiveWarn.classList.remove('hidden');
      else dealLiveWarn.classList.add('hidden');
    }
  }

  function setOverviewAccountLine(text, tooltip) {
    if (!overviewAccount) return;
    if (!text) {
      overviewAccount.classList.add('hidden');
      overviewAccount.textContent = '';
      overviewAccount.removeAttribute('data-tooltip');
      return;
    }
    overviewAccount.textContent = text;
    overviewAccount.classList.remove('hidden');
    if (tooltip) overviewAccount.setAttribute('data-tooltip', tooltip);
    else overviewAccount.removeAttribute('data-tooltip');
  }

  function setAccount(data) {
    if (mainPlaceholder) mainPlaceholder.classList.remove('text-red-500');
    if (!data || !data.accountId) {
      setOverviewAccountLine('', '');
      state.accountCurrency = '';
      updateProfileBadge();
      fetch('/api/config').then(function (r) { return r.json(); }).then(function (cfg) {
        state.activeProfile = cfg.activeProfile || 'demo';
        updateProfileBadge();
      }).catch(function () { state.activeProfile = 'demo'; updateProfileBadge(); });
      if (mainPlaceholder) { mainPlaceholder.textContent = ''; mainPlaceholder.classList.add('hidden'); }
      if (splashHint) { splashHint.textContent = ''; splashHint.classList.add('hidden'); }
      fetch('/api/config').then(function (r) { return r.json(); }).then(function (cfg) {
        syncHeaderInstrument(state, cfg);
      }).catch(function () {});
      setBaseEnabled(false);
      if (onWorkspaceConnectionChange) onWorkspaceConnectionChange(false);
      state.currentMinDealSize = null;
      state.currentDealCurrency = '';
      state.currentContractSize = 1;
      state.currentLotSize = null;
      state.currentMarginFactor = null;
      state.currentValueOfOnePip = null;
      state.currentScalingFactor = null;
      state.currentExchangeRateToAccount = null;
      var minEl = document.getElementById('dealMinSize');
      if (minEl) { minEl.classList.add('hidden'); minEl.textContent = 'Min: —'; }
      var orderMinEl = document.getElementById('orderMinSize');
      if (orderMinEl) { orderMinEl.classList.add('hidden'); orderMinEl.textContent = 'Min: —'; }
      var currencyEl = document.getElementById('dealCurrency');
      if (currencyEl) currencyEl.textContent = '—';
      clearDealMessage();
      return;
    }
    var banner = document.getElementById('disconnectBanner');
    if (banner) banner.classList.add('hidden');
    if (splashHint) splashHint.classList.remove('text-red-200');
    state.accountCurrency = data.currencyIsoCode || '';
    state.activeProfile = data.activeProfile || 'demo';
    updateProfileBadge();
    var accountParts = [];
    if (data.accountId) accountParts.push(data.accountId);
    if (data.accountType) accountParts.push(data.accountType);
    var accountLine = accountParts.length ? accountParts.join(' · ') : '';
    setOverviewAccountLine(
      accountLine,
      (state.activeProfile === 'live' ? 'Live IG account' : 'Demo IG account') +
        (data.reroutingEnvironment ? ' · ' + data.reroutingEnvironment : '')
    );
    if (mainPlaceholder) mainPlaceholder.textContent = '';
    var sessionActive = state.engineStatus === 'running' || state.engineStatus === 'connected';
    setBaseEnabled(sessionActive);
    if (onWorkspaceConnectionChange) onWorkspaceConnectionChange(sessionActive);
    if (sessionActive) socket.emit('getWatchlists');
    fetch('/api/config').then(function (r) { return r.json(); }).then(function (cfg) {
      syncHeaderInstrument(state, cfg);
      var sizeEl = document.getElementById('dealSize');
      if (sizeEl && cfg.defaultSize) {
        if (!sizeEl.value) sizeEl.value = cfg.defaultSize;
        if (!sizeEl.placeholder) sizeEl.placeholder = cfg.defaultSize;
      }
      var orderSizeEl = document.getElementById('orderSize');
      if (orderSizeEl && cfg.defaultSize) {
        if (!orderSizeEl.value) orderSizeEl.value = cfg.defaultSize;
        if (!orderSizeEl.placeholder) orderSizeEl.placeholder = cfg.defaultSize;
      }
    }).catch(function () {});
  }

  socket.on('account', setAccount);

  var disconnectBanner = document.getElementById('disconnectBanner');
  socket.on('disconnect', function () {
    setAccount(null);
    if (disconnectBanner) disconnectBanner.classList.remove('hidden');
    if (splashHint) splashHint.textContent = 'Server disconnected. Open Account or Home to reconnect.';
    if (splashHint) splashHint.classList.add('text-red-200');
  });

  socket.on('status', function (status) {
    if (splashHint && status === 'connecting') splashHint.textContent = 'Connecting...';
    updateProfileBadge();
  });

  socket.on('login_error', function (msg) {
    if (splashHint) splashHint.textContent = 'Error: ' + msg;
    if (splashHint) splashHint.classList.add('text-red-500');
    if (mainPlaceholder) { mainPlaceholder.textContent = 'Error: ' + msg; mainPlaceholder.classList.remove('hidden'); mainPlaceholder.classList.add('text-red-500'); }
  });

  fetch('/api/config').then(function (r) { return r.json(); }).then(function (cfg) {
    state.activeProfile = cfg.activeProfile || 'demo';
    updateProfileBadge();
  }).catch(function () { state.activeProfile = 'demo'; updateProfileBadge(); });

  return {
    updateProfileFromConfig: function (cfg) {
      state.activeProfile = (cfg && cfg.activeProfile) || 'demo';
      updateProfileBadge();
    }
  };
}
