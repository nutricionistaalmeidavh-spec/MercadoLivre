(() => {
  const SYSTEMS = [['PDV', 'PDV ArtiSys'], ['POSPDV', 'POSPDV ArtiSys'], ['MARKETPDV', 'MarketPDV'], ['OFICINA', 'ArtiSys Oficina'], ['NUTRIWAY', 'NutriWay'], ['ALMOXARIFADO', 'ArtiSys Almoxarifado'], ['FROTA', 'ArtiSys Frota'], ['HOLERITE', 'Ponto e Holerite'], ['BARBEARIA', 'Nexus Barber'], ['CLINICA', 'ArtiSys Clínica'], ['PETSHOP', 'PetShop ArtiSys'], ['WPPPROSPECTOR', 'ArtiSys CRM'], ['LOJA_ROUPAS', 'Loja de Roupas'], ['PDV_NEXUS_2', 'PDV Nexus 2.0']];
  const NAMES = Object.fromEntries(SYSTEMS);
  // O Nexus tem fluxo próprio de avaliação e segue só para consulta.
  const READ_ONLY = new Set(['PDV_NEXUS_2']);
  // Estes já têm cadastro próprio nesta página, com os campos que cada um exige.
  const ONLINE = { obra: ['Obra na Mão', 'obra-na-mao', 'obraCreateDetails'], debora: ['Débora Lactação', 'debora-lactacao', 'deboraLicenseDetails'], loja: ['Loja Online', 'loja-online', 'lojaCreateDetails'] };
  const UNLINK = new Set(['WPPPROSPECTOR', 'PETSHOP', 'POSPDV', 'MARKETPDV']);
  const LIMIT = new Set(['WPPPROSPECTOR', 'POSPDV']);
  const SITUATIONS = { active: ['Em uso', 'ok'], waiting: ['Ainda não ativou', 'wait'], expired: ['Vencida', 'off'], suspended: ['Suspensa', 'off'], cancelled: ['Cancelada', 'off'] };
  const PAGE = 30;
  const $ = id => document.getElementById(id);
  const systemsBox = $('desktopSystems'), picker = $('releaseSystem'), form = $('desktopRelease'), result = $('releaseResult');
  if (!systemsBox) return;
  const rowsById = new Map();
  const day = value => value ? new Date(value).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '';
  const moment = value => value ? new Date(value).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' }) : '';
  const manage = data => ArtisysSecurity.send('/api/license-center/desktop/manage', data);
  const query = data => api('/api/license-center/desktop', { method: 'POST', body: JSON.stringify(data) });

  function codeBox(title, data, note) {
    return `<div class="code-box"><strong>${esc(title)}</strong><div class="code">${esc(data.code)}</div><div>${esc(note)} O código vale até ${esc(moment(data.code_expires_at))}.</div><button class="btn" style="margin-top:10px" type="button" data-copy="${esc(data.code)}">Copiar código</button></div>`;
  }
  const mailNote = (data, email) => data.emailed ? `E-mail enviado para ${email}.` : 'O e-mail não saiu: envie este código ao cliente.';

  // ---------- Liberar
  picker.insertAdjacentHTML('beforeend', `<optgroup label="Sistemas desktop">${SYSTEMS.filter(([id]) => !READ_ONLY.has(id)).map(([id, name]) => `<option value="${id}">${esc(name)}</option>`).join('')}</optgroup><optgroup label="Sistemas online">${Object.entries(ONLINE).map(([id, [name]]) => `<option value="${id}">${esc(name)}</option>`).join('')}</optgroup>`);
  const only = (name, show) => { form.querySelector(`[data-only="${name}"]`).hidden = !show; };
  picker.addEventListener('change', () => {
    result.innerHTML = '';
    const online = ONLINE[picker.value];
    form.hidden = !picker.value || Boolean(online);
    only('crm', picker.value === 'WPPPROSPECTOR');
    if (online) {
      const target = $(online[2]);
      openPanelFor(target);
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      picker.value = '';
    }
  });
  form.elements.period.addEventListener('change', () => only('date', form.elements.period.value === 'date'));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const { email, period, expires_on: date, max_devices: devices } = form.elements;
    const product = picker.value, address = email.value.trim();
    const problem = !address.includes('@') ? 'Informe o e-mail do cliente.' : !period.value ? 'Escolha a validade.' : period.value === 'date' && !date.value ? 'Escolha até quando vale.' : '';
    if (problem) { result.innerHTML = `<div class="error-box">${esc(problem)}</div>`; return; }
    const until = period.value === 'date' ? `válida até ${day(`${date.value}T12:00:00-03:00`)}` : period.value === 'lifetime' ? 'vitalícia' : `por ${period.selectedOptions[0].textContent}`;
    try {
      const data = await ArtisysSecurity.confirmAndRun({
        title: 'Liberar este acesso?', button: 'Liberar acesso', description: `${NAMES[product]}, licença ${until}, para ${address}.`,
        run: () => manage({ action: 'issue', product, email: address, period: period.value, expires_on: date.value, max_devices: Number(devices.value) })
      });
      if (!data) return;
      result.innerHTML = codeBox(`${NAMES[product]} liberado`, data, mailNote(data, address));
      form.reset(); only('date', false); form.hidden = true; picker.value = '';
      await refresh(product);
    } catch (error) { result.innerHTML = `<div class="error-box">${esc(error.message)}</div>`; }
  });

  // ---------- Sistemas
  function render(systems) {
    const counts = new Map(systems.map(item => [item.product, item]));
    const known = SYSTEMS.map(([id]) => id).concat(systems.map(item => item.product).filter(id => !NAMES[id]));
    const order = known.map((id, index) => ({ id, index, live: counts.get(id)?.live || 0, total: counts.get(id)?.total || 0 })).sort((a, b) => b.live - a.live || b.total - a.total || a.index - b.index);
    systemsBox.innerHTML = order.map(({ id, live, total }) => `<details class="panel product-panel anchor-target" data-system="${esc(id)}" data-total="${total}"><summary class="product-summary"><span class="product-summary-main"><h2>${esc(NAMES[id] || id)}</h2></span><span class="product-summary-meta" data-count>${countText(live)}</span></summary><div class="panel-body"></div></details>`).join('');
  }
  const countText = live => live ? `<strong>${live}</strong> ativa${live === 1 ? '' : 's'}` : 'nenhuma ativa';

  function open(panel) {
    const body = panel.querySelector('.panel-body');
    if (!body.dataset.ready) {
      body.dataset.ready = '1';
      body.innerHTML = `<form class="system-filters" role="search" ${Number(panel.dataset.total) > 4 ? '' : 'hidden'}><input name="q" type="search" inputmode="email" maxlength="120" autocomplete="off" aria-label="Buscar por e-mail" placeholder="Buscar por e-mail"><select name="status" aria-label="Situação"><option value="all">Todas</option><option value="active">Em uso</option><option value="waiting">Ainda não ativou</option><option value="ended">Encerradas</option></select></form><p class="muted" data-meta role="status"></p><div class="license-list"></div><div class="pager"><button class="btn" type="button" data-more hidden>Carregar mais</button></div>`;
      const filters = body.querySelector('form'); let timer;
      filters.addEventListener('submit', event => { event.preventDefault(); load(panel); });
      filters.elements.q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => load(panel), 350); });
      filters.elements.status.addEventListener('change', () => load(panel));
      body.querySelector('[data-more]').addEventListener('click', () => load(panel, true));
    }
    load(panel);
  }

  async function load(panel, append = false) {
    const body = panel.querySelector('.panel-body'), filters = body.querySelector('form'), list = body.querySelector('.license-list'), meta = body.querySelector('[data-meta]'), more = body.querySelector('[data-more]');
    const turn = panel.turn = (panel.turn || 0) + 1;
    more.disabled = true;
    if (!append) panel.offset = 0;
    if (!list.children.length) meta.textContent = 'Carregando…';
    try {
      const data = await query({ q: filters.elements.q.value, status: filters.elements.status.value, product: panel.dataset.system, limit: PAGE, offset: panel.offset });
      if (turn !== panel.turn) return;
      const rows = data.licenses.filter(item => !append || !list.querySelector(`[data-license="${CSS.escape(item.id)}"]`));
      rows.forEach(item => rowsById.set(item.id, item));
      panel.offset += data.licenses.length;
      const html = rows.map(card).join('');
      if (append) list.insertAdjacentHTML('beforeend', html); else list.innerHTML = html;
      meta.textContent = data.total ? (data.total > panel.offset ? `${panel.offset} de ${data.total}` : '') : 'Nenhuma licença aqui.';
      more.hidden = !data.licenses.length || panel.offset >= data.total;
    } catch (error) { if (turn === panel.turn) meta.textContent = error.message; }
    finally { if (turn === panel.turn) more.disabled = false; }
  }

  function card(item) {
    const [label, tone] = SITUATIONS[item.situation] || [item.situation, ''];
    const live = ['active', 'waiting'].includes(item.situation), editable = !READ_ONLY.has(item.product);
    const order = String(item.orderRef || '').startsWith('ml-') ? item.orderRef.slice(3) : '';
    const use = item.activatedAt ? `Ativada em ${day(item.activatedAt)} · último acesso ${day(item.lastSeenAt)}` : `Liberada em ${day(item.createdAt)}`;
    const act = (action, text, extra = '') => `<button class="btn${action === 'cancel' || action === 'suspend' ? ' danger' : ''}" type="button" data-act="${action}" ${extra}>${esc(text)}</button>`;
    const main = !editable ? '' : live ? act('code', 'Novo código') + act('suspend', 'Suspender') : item.situation === 'suspended' ? act('reactivate', 'Reativar') : '';
    const computers = (item.computers || []).map((computer, index) => `<div class="computer"><span>Computador ${index + 1} <small class="muted">${esc(computer.id.slice(0, 14))} · desde ${day(computer.activatedAt)}</small></span><span class="license-actions">${act('recovery', 'Recuperar senha', `data-computer="${esc(computer.id)}"`)}${UNLINK.has(item.product) ? act('computer', 'Desvincular', `data-computer="${esc(computer.id)}"`) : ''}</span></div>`).join('');
    const extra = editable && live ? `<details><summary>Mais opções</summary>${computers}<div class="license-actions" style="margin-top:8px">${LIMIT.has(item.product) ? act('limit', `Limite: ${item.maxDevices} computador${item.maxDevices === 1 ? '' : 'es'}`) : ''}${act('cancel', 'Cancelar licença')}</div></details>` : '';
    return `<article class="license" data-license="${esc(item.id)}"><div class="license-top"><strong>${esc(item.email)}</strong><span class="pill ${tone}">${esc(label)}</span></div><div class="muted">${item.trial ? 'Avaliação · ' : ''}${item.expiresAt ? `Vale até ${day(item.expiresAt)}` : 'Vitalícia'} · ${esc(use)}</div>${order ? `<a class="muted" href="/admin?view=pedidos&order=${esc(order)}">Pedido ${esc(order)}</a>` : ''}${main ? `<div class="license-actions">${main}</div>` : ''}<div data-out aria-live="polite"></div>${extra}</article>`;
  }

  const ACTIONS = {
    code: item => ({ title: 'Gerar novo código?', button: 'Gerar e enviar', description: `Um código novo vai para ${item.email}. O anterior deixa de valer. Computadores já ativados continuam funcionando.`, data: { action: 'code' } }),
    suspend: item => ({ title: 'Suspender esta licença?', button: 'Suspender', description: `${item.email} perde o acesso ao ${NAMES[item.product]} quando o sistema verificar a licença. Um computador sem internet pode continuar funcionando. Dá para reativar depois.`, data: { action: 'status', status: 'SUSPENDED' } }),
    reactivate: item => ({ title: 'Reativar esta licença?', button: 'Reativar', description: `${item.email} volta a usar o ${NAMES[item.product]}.`, data: { action: 'status', status: 'ACTIVE' } }),
    cancel: item => ({ title: 'Cancelar esta licença?', button: 'Cancelar licença', description: `Encerra a licença de ${item.email} no ${NAMES[item.product]}. Para o cliente voltar, será preciso liberar outra.`, data: { action: 'status', status: 'CANCELLED' } }),
    recovery: (item, computer) => ({ title: 'Gerar código de recuperação?', button: 'Gerar código', description: `Serve para ${item.email} criar uma senha nova neste computador. Você envia o código ao cliente.`, data: { action: 'recovery', email: item.email, computer_id: computer } }),
    computer: (item, computer) => ({ title: 'Desvincular este computador?', button: 'Desvincular', description: `Libera a vaga na licença de ${item.email}. Se a licença foi ativada sem internet, ela pode continuar funcionando nele até vencer.`, data: { action: 'computer', computer_id: computer } })
  };

  systemsBox.addEventListener('toggle', event => { if (event.target.matches('[data-system]') && event.target.open) open(event.target); }, true);
  systemsBox.addEventListener('click', async event => {
    const button = event.target.closest('[data-act]'); if (!button) return;
    const box = button.closest('[data-license]'), item = rowsById.get(box.dataset.license), panel = button.closest('[data-system]');
    if (button.dataset.act === 'limit') return editLimit(box, item, panel);
    const step = ACTIONS[button.dataset.act](item, button.dataset.computer);
    try {
      const data = await ArtisysSecurity.confirmAndRun({ ...step, run: () => manage({ license_id: item.id, ...step.data }) });
      if (!data) return;
      if (data.code) box.querySelector('[data-out]').innerHTML = button.dataset.act === 'recovery' ? codeBox('Código de recuperação', data, 'Envie ao cliente.') : codeBox('Novo código', data, mailNote(data, item.email));
      else await refresh(panel.dataset.system);
    } catch (error) { box.querySelector('[data-out]').innerHTML = `<div class="error-box">${esc(error.message)}</div>`; }
  });

  function editLimit(box, item, panel) {
    const out = box.querySelector('[data-out]');
    out.innerHTML = `<form class="license-actions"><input class="btn" name="limit" type="number" min="1" max="20" value="${item.maxDevices}" aria-label="Computadores permitidos" style="width:90px"><button class="btn primary" type="submit">Salvar limite</button></form>`;
    out.querySelector('form').addEventListener('submit', async event => {
      event.preventDefault();
      const max = Number(event.target.elements.limit.value);
      try {
        const data = await ArtisysSecurity.confirmAndRun({ title: 'Mudar o limite?', button: 'Salvar limite', description: `${item.email} poderá usar o ${NAMES[item.product]} em até ${max} computador${max === 1 ? '' : 'es'}.`, run: () => manage({ action: 'limit', license_id: item.id, max_devices: max }) });
        if (data) await refresh(panel.dataset.system);
      } catch (error) { out.innerHTML = `<div class="error-box">${esc(error.message)}</div>`; }
    });
  }

  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-copy]'); if (!button) return;
    try { await navigator.clipboard.writeText(button.dataset.copy); button.textContent = 'Copiado'; } catch { button.textContent = button.dataset.copy; }
  });

  /** Atualiza os totais sem fechar o que está aberto; recarrega só o sistema que mudou. */
  async function refresh(product) {
    const data = await query({ limit: 1 });
    if (!systemsBox.querySelector('[data-system]')) render(data.systems || []);
    for (const panel of systemsBox.querySelectorAll('[data-system]')) {
      const count = (data.systems || []).find(item => item.product === panel.dataset.system);
      panel.dataset.total = count?.total || 0;
      panel.querySelector('[data-count]').innerHTML = countText(count?.live || 0);
      if (panel.dataset.system === product && panel.open) await load(panel);
    }
  }
  refresh().catch(error => { systemsBox.innerHTML = `<div class="panel error-box">${esc(error.message)}</div>`; });
})();
