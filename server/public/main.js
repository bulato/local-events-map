const $loading = document.getElementById('loading');
const $windowInfo = document.getElementById('windowInfo');
const fmt = (iso) => {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString(undefined, { year:'numeric', month:'short', day:'numeric' });
  } catch { return iso || ''; }
};
const showLoading = (on = true) => {
  if ($loading) $loading.style.display = on ? 'flex' : 'none';
};

async function loadEvents(city = 'Munich', days = 21) {
  showLoading(true);
  try {
    const res = await fetch(`/api/events?city=${city}&days=${days}`);
    const data = await res.json();

    // Reflect current time window on UI
    if (data.windowStartISO && data.windowEndISO && $windowInfo) {
      $windowInfo.textContent = `Showing ${fmt(data.windowStartISO)} → ${fmt(data.windowEndISO)}  (${data.count_merged ?? (data.events?.length || 0)} events)`;
    } else if ($windowInfo) {
      $windowInfo.textContent = '';
    }

    console.log('Loaded events:', data.events);
    // TODO: render markers on map or list here
  } catch (err) {
    console.error('Failed to load events:', err);
  } finally {
    showLoading(false);
  }
}

loadEvents();