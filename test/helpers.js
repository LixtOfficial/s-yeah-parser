/** Minimal HTML & JSON fixtures mirroring real upstream sources. */

export const energyKsPage = ({
  todayDate = '18.12.2026',
  tomorrowDate = '19.12.2026',
  dateModified = '2026-12-18T16:40:00+02:00',
  todayBody = '',
  tomorrowBody = '<p>Графік на завтра ще не опубліковано — зазвичай енергокомпанії публікують його ввечері напередодні.</p>',
} = {}) => `<!DOCTYPE html>
<html lang="uk"><head>
<script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org',
  '@graph': [{ '@type': 'WebPage', dateModified }],
})}</script>
</head><body>
  <section>
    <h2 id="sogodni">Графік на сьогодні, ${todayDate} (пт)</h2>
    ${todayBody}
    <h2 id="zavtra">Графік на завтра, ${tomorrowDate} (сб)</h2>
    ${tomorrowBody}
  </section>
</body></html>`;

export const kolybudePage = ({
  heading = 'Графік по чергах на сьогодні, 18 грудня 2026 — Тестова область',
  dateModified = null,
  updated = 'оновлено 16:40',
  todayItems = '',
  tomorrowSection = '<p>Графік на завтра оператор ще не опублікував.</p>',
  extraOperator = '',
} = {}) => `<!DOCTYPE html>
<html lang="uk"><head>${
  dateModified
    ? `<script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@graph': [{ '@type': 'WebPage', dateModified }],
      })}</script>`
    : ''
}</head><body>
  <p>${updated}</p>
  <h2>${heading}</h2>
  ${todayItems}
  ${extraOperator}
  ${tomorrowSection}
  <h2>Як читати графік</h2>
</body></html>`;

export const allYesHours = (overrides = {}) => {
  const hours = {};
  for (let i = 1; i <= 24; i++) hours[String(i)] = 'yes';
  return { ...hours, ...overrides };
};

export const factJsonDoc = ({
  todayTs,
  tomorrowTs = null,
  queues = ['1.1', '1.2'],
  update = '18.12.2026 16:34',
  lastUpdated = '2026-12-18T14:55:00.000Z',
  overrides = {},
} = {}) => {
  const makeDay = () =>
    Object.fromEntries(queues.map((id) => [`GPV${id}`, allYesHours(overrides[id] ?? {})]));
  const data = { [todayTs]: makeDay() };
  if (tomorrowTs) data[tomorrowTs] = makeDay();
  return {
    regionId: 'test',
    lastUpdated,
    fact: { data, update, today: todayTs },
  };
};
