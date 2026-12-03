/* Event page: keeps feeds + weather fresh so the new tab opens with data already cached */
const ensureAlarm = () => browser.alarms.get('refresh').then(a => { if (!a) browser.alarms.create('refresh', { delayInMinutes: 1, periodInMinutes: 15 }); });
browser.runtime.onInstalled.addListener(ensureAlarm);
browser.runtime.onStartup.addListener(ensureAlarm);
browser.alarms.onAlarm.addListener(async a => {
  if (a.name !== 'refresh') return;
  const cfg = { ...DEFAULTS, ...await S.get('cfg', {}) };
  await Promise.all([cfg.sidebar ? refreshAllFeeds({ maxAge: STALE }) : null, refreshWeather(cfg)]);
});
