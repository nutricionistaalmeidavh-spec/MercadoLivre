(() => {
  const PRODUCTS = { PDV: 'PDV ArtiSys', POSPDV: 'POSPDV ArtiSys', MARKETPDV: 'MarketPDV', PDV_NEXUS_2: 'PDV Nexus 2.0', OFICINA: 'ArtiSys Oficina', NUTRIWAY: 'NutriWay', ALMOXARIFADO: 'ArtiSys Almoxarifado', FROTA: 'ArtiSys Frota', HOLERITE: 'Ponto e Holerite', BARBEARIA: 'Nexus Barber', CLINICA: 'ArtiSys Clínica', PETSHOP: 'PetShop ArtiSys', WPPPROSPECTOR: 'ArtiSys CRM', LOJA_ROUPAS: 'Loja de Roupas' };
  const SITUATIONS = { active: ['Em uso', 'ok'], waiting: ['Ainda não ativou', 'wait'], expired: ['Vencida', 'off'], suspended: ['Suspensa', 'off'], cancelled: ['Cancelada', 'off'] };
  const PAGE = 30;
  const form = document.getElementById('desktopFilters');
  const list = document.getElementById('desktopList');
  const meta = document.getElementById('desktopMeta');
  const more = document.getElementById('desktopMore');
  if (!form) return;
  form.elements.product.insertAdjacentHTML('beforeend', Object.entries(PRODUCTS).map(([id, name]) => `<option value="${id}">${esc(name)}</option>`).join(''));

  let request = 0, offset = 0, shown = new Set(), firstLoad = true;
  const day = value => value ? new Date(value).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '';

  function card(item) {
    const [label, tone] = SITUATIONS[item.situation] || [item.situation, ''];
    const origin = String(item.orderRef || '').startsWith('ml-') ? `Agente Mercado Livre · pedido ${item.orderRef.slice(3)}` : item.orderRef ? 'Venda do site' : '';
    const use = item.activatedAt ? `Ativada em ${day(item.activatedAt)} · ${item.devices} computador${item.devices === 1 ? '' : 'es'} · último acesso ${day(item.lastSeenAt)}` : `Liberada em ${day(item.createdAt)}`;
    return `<article class="desktop-license"><div class="desktop-license-top"><strong>${esc(item.email)}</strong><span class="pill ${tone}">${esc(label)}</span></div><div>${esc(PRODUCTS[item.product] || item.product)}${item.trial ? ' · avaliação' : ''} · ${item.expiresAt ? `vale até ${day(item.expiresAt)}` : 'vitalícia'}</div><div class="muted">${esc(use)}</div>${origin ? `<div class="muted">${esc(origin)}</div>` : ''}${['active', 'waiting'].includes(item.situation) && item.product !== 'PDV_NEXUS_2' ? `<div><button class="btn" type="button" data-resend="${esc(item.id)}" data-email="${esc(item.email)}">Reenviar código</button></div>` : ''}</article>`;
  }

  async function load(append = false) {
    const current = ++request;
    more.disabled = true;
    if (!append) { offset = 0; shown = new Set(); }
    meta.textContent = 'Carregando licenças…';
    try {
      const fields = new FormData(form);
      const data = await api('/api/license-center/desktop', { method: 'POST', body: JSON.stringify({ q: fields.get('q'), product: fields.get('product'), status: fields.get('status'), limit: PAGE, offset }) });
      if (current !== request) return;
      const rows = data.licenses.filter(item => !shown.has(item.id));
      rows.forEach(item => shown.add(item.id));
      offset += data.licenses.length;
      const html = rows.map(card).join('');
      if (append) list.insertAdjacentHTML('beforeend', html); else list.innerHTML = html;
      meta.textContent = data.total ? `${shown.size} de ${data.total} licenças` : 'Nenhuma licença encontrada.';
      more.hidden = !data.licenses.length || offset >= data.total;
      if (firstLoad) { document.getElementById('desktopCount').textContent = data.total; firstLoad = false; }
    } catch (error) {
      if (current !== request) return;
      meta.textContent = error.message;
      if (!append) { list.innerHTML = ''; more.hidden = true; }
    } finally { if (current === request) more.disabled = false; }
  }

  list.addEventListener('click', async event => {
    const button = event.target.closest('[data-resend]'); if (!button) return;
    try {
      const result = await ArtisysSecurity.resend(button.dataset.resend, null, button.dataset.email);
      if (result) meta.textContent = result.message;
    } catch (error) { meta.textContent = error.message; }
  });

  let timer;
  form.addEventListener('submit', event => { event.preventDefault(); load(); });
  form.elements.q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => load(), 350); });
  form.elements.product.addEventListener('change', () => load());
  form.elements.status.addEventListener('change', () => load());
  more.addEventListener('click', () => load(true));
  load();
})();
