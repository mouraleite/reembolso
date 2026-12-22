/**
 * expenses.js — Módulo de Despesas
 */
const ExpensesPage = {
  currentTab: 'pending',
  _currentScope: localStorage.getItem('active_scope') || 'personal',
  categories: [],
  costCenters: [],
  filters: {},
  sortField: 'expense_date',
  sortDirection: 'desc',
  currentFilteredExpenses: [],
  _tbodyClickBound: false,
  _mileageRates: null,
  _mileageRatesFetchedAt: 0,

  _BRAZIL_UFS: new Set([
    'ac', 'al', 'ap', 'am', 'ba', 'ce', 'df', 'es', 'go',
    'ma', 'mt', 'ms', 'mg', 'pa', 'pb', 'pr', 'pe', 'pi',
    'rj', 'rn', 'rs', 'ro', 'rr', 'sc', 'sp', 'se', 'to'
  ]),
  _BRAZIL_STATES: new Set([
    'acre', 'alagoas', 'amapa', 'amazonas', 'bahia', 'ceara',
    'distrito federal', 'espirito santo', 'goias', 'maranhao',
    'mato grosso', 'mato grosso do sul', 'minas gerais', 'para',
    'paraiba', 'parana', 'pernambuco', 'piaui', 'rio de janeiro',
    'rio grande do norte', 'rio grande do sul', 'rondonia', 'roraima',
    'santa catarina', 'sao paulo', 'sergipe', 'tocantins'
  ]),
  _STREET_PREFIXES: [
    'rua ', 'r ', 'avenida ', 'av ', 'rodovia ', 'rod ',
    'estrada ', 'est ', 'alameda ', 'al ', 'praca ', 'pca ', 'travessa ', 'tv '
  ],

  normalizeText(text) {
    if (!text) return '';
    return String(text)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  },

  _cleanAddressSegments(address, keepOriginalCase = false) {
    const rawStr = String(address || '').trim();
    if (!rawStr) return [];
    const stripAccents = (s) => this.normalizeText(s);
    const noCepRaw = rawStr.replace(/\b\d{5}-?\d{3}\b/g, '');
    const rawParts = noCepRaw.split(',').map(p => p.replace(/^[\s\-]+|[\s\-]+$/g, '')).filter(Boolean);

    let hadRegionMarker = false;
    let cleaned = [];

    for (let origPart of rawParts) {
      let normPart = stripAccents(origPart);
      if (!normPart || normPart === 'brasil' || normPart === 'brazil' || this._BRAZIL_UFS.has(normPart)) continue;
      if (/^\d+$/.test(normPart)) continue;
      if (normPart.startsWith('regiao ') || normPart.startsWith('microrregiao ') || normPart.startsWith('mesorregiao ')) {
        hadRegionMarker = true;
        continue;
      }

      const ufMatch = origPart.match(/(?:\s*[-/]\s*)([a-zA-Z]{2})$/);
      if (ufMatch && this._BRAZIL_UFS.has(ufMatch[1].toLowerCase())) {
        origPart = origPart.slice(0, ufMatch.index).replace(/[\s\-]+$/g, '').trim();
        normPart = stripAccents(origPart);
      }

      if (!normPart || this._BRAZIL_UFS.has(normPart) || /^\d+$/.test(normPart)) continue;

      if (origPart.includes(' - ')) {
        const idx = origPart.indexOf(' - ');
        const left = origPart.slice(0, idx).trim();
        const right = origPart.slice(idx + 3).trim();
        if (/^\d+$/.test(left) && right) {
          origPart = right;
          normPart = stripAccents(origPart);
        }
      }

      if (normPart && normPart !== 'brasil' && normPart !== 'brazil') {
        cleaned.push(keepOriginalCase ? origPart.trim() : normPart);
      }
    }

    if (hadRegionMarker && cleaned.length >= 2 && this._BRAZIL_STATES.has(stripAccents(cleaned[cleaned.length - 1]))) {
      cleaned.pop();
    }

    if (cleaned.length === 1 && cleaned[0].includes(' - ')) {
      const idx = cleaned[0].indexOf(' - ');
      const left = cleaned[0].slice(0, idx).trim();
      const right = cleaned[0].slice(idx + 3).trim();
      const leftNorm = stripAccents(left).replace(/\./g, '');
      if (this._STREET_PREFIXES.some(p => leftNorm.startsWith(p)) && right) {
        cleaned = [left, right];
      }
    }

    return cleaned;
  },

  extractCity(address) {
    const parts = this._cleanAddressSegments(address, false);
    return parts.length > 0 ? parts[parts.length - 1] : '';
  },

  extractDisplayCity(address) {
    const parts = this._cleanAddressSegments(address, true);
    return parts.length > 0 ? parts[parts.length - 1] : String(address || '').trim();
  },

  _normalizeStreetToken(seg) {
    return String(seg || '')
      .replace(/\bav(?:\.(?=\s|$)|\b)/g, 'avenida')
      .replace(/\br(?:\.(?=\s|$)|\b)/g, 'rua')
      .replace(/\brod(?:\.(?=\s|$)|\b)/g, 'rodovia')
      .replace(/\bdr(?:\.(?=\s|$)|\b)/g, 'doutor')
      .replace(/\s+/g, ' ')
      .trim();
  },

  isSameKmDestination(dest1, dest2) {
    const n1 = this.normalizeText(dest1);
    const n2 = this.normalizeText(dest2);
    if (!n1 || !n2) return false;
    if (n1 === n2) return true;

    const c1 = this.extractCity(dest1);
    const c2 = this.extractCity(dest2);
    if (!c1 || !c2 || c1 !== c2) return false;

    const parts1 = this._cleanAddressSegments(dest1, false);
    const parts2 = this._cleanAddressSegments(dest2, false);
    const spec1 = parts1.slice(0, -1).map(p => this._normalizeStreetToken(p)).filter(Boolean);
    const spec2 = parts2.slice(0, -1).map(p => this._normalizeStreetToken(p)).filter(Boolean);

    if (spec1.length === 0 || spec2.length === 0) return true;
    return spec1[0] === spec2[0] || spec1[0].includes(spec2[0]) || spec2[0].includes(spec1[0]);
  },

  extractKmRoute(description) {
    if (!description) return { origin: '', dest: '' };
    const desc = String(description).trim();
    const m = desc.match(/Quilometragem:\s*(.*?)\s*(?:→|->)\s*(.*?)\s*\(\s*\d+(?:[.,]\d+)?\s*km\b/i);
    if (m) return { origin: m[1].trim(), dest: m[2].trim() };
    if (desc.includes('→') || desc.includes('->')) {
      const body = desc.replace(/^Quilometragem:\s*/i, '');
      const sep = body.includes('→') ? '→' : '->';
      const idx = body.indexOf(sep);
      const orig = body.slice(0, idx).trim();
      const rest = body.slice(idx + sep.length);
      const dest = rest.split(/\s*\|\s*Pedágio:|\s*\(Ida e Volta\)/i)[0].trim();
      return { origin: orig, dest };
    }
    return { origin: '', dest: '' };
  },

  async ensureMileageRates(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && this._mileageRates && this._mileageRates.length > 0 && (now - this._mileageRatesFetchedAt) < 30000) {
      return this._mileageRates;
    }
    try {
      const rates = await Api.getMileageRates();
      if (Array.isArray(rates) && rates.length > 0) {
        const extractLevelNumber = (name) => {
          if (!name) return 999999;
          const m = String(name).match(/(?:n[íi]vel\s*)?(\d+)/i);
          return m ? parseInt(m[1], 10) : 999999;
        };
        rates.sort((a, b) => {
          const numA = extractLevelNumber(a.name);
          const numB = extractLevelNumber(b.name);
          if (numA !== numB) return numA - numB;
          return (a.name || '').localeCompare(b.name || '');
        });
        this._mileageRates = rates;
        this._mileageRatesFetchedAt = now;
        if (window._db) {
          window._db.mileage_rates = rates;
        }
        return rates;
      }
    } catch(e) {
      console.warn('Erro ao carregar taxas de quilometragem:', e);
    }
    if (this._mileageRates && this._mileageRates.length > 0) {
      return this._mileageRates;
    }
    if (window._db && Array.isArray(window._db.mileage_rates) && window._db.mileage_rates.length > 0) {
      this._mileageRates = window._db.mileage_rates;
      return this._mileageRates;
    }
    return [];
  },

  _parseRateNumber(val) {
    if (typeof val === 'number') return isNaN(val) ? 0 : val;
    const cleaned = String(val ?? '').replace(/[^\d.,]/g, '').replace(',', '.');
    const parsed = parseFloat(cleaned);
    return isNaN(parsed) ? 0 : parsed;
  },

  getMileageRateForUser(user) {
    const rates = (this._mileageRates && this._mileageRates.length > 0)
      ? this._mileageRates
      : (window._db?.mileage_rates || []);
    
    const activeRates = rates.filter(r => r.active !== false && r.active !== 0 && r.active !== 'false');

    const normalize = (str) => (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();

    let funcName = (user?.job_function?.name || user?.job_function_name || '').trim();
    if (!funcName && user?.job_function_id && Array.isArray(window._db?.job_functions)) {
      const found = window._db.job_functions.find(f => f.id === user.job_function_id);
      if (found) funcName = (found.name || '').trim();
    }

    const normFunc = normalize(funcName);

    if (normFunc && activeRates.length > 0) {
      // 1. Direct match in applicable_functions
      for (const r of activeRates) {
        let funcs = [];
        if (r.applicable_functions) {
          if (Array.isArray(r.applicable_functions)) {
            funcs = r.applicable_functions;
          } else {
            try {
              const parsed = JSON.parse(r.applicable_functions);
              if (Array.isArray(parsed)) funcs = parsed;
            } catch(e) {
              funcs = String(r.applicable_functions).split(',').map(s => s.trim());
            }
          }
        }
        for (const fn of funcs) {
          const normFn = normalize(fn);
          if (normFn && (normFn === normFunc || normFunc.includes(normFn) || normFn.includes(normFunc))) {
            const parsedRate = this._parseRateNumber(r.rate);
            if (parsedRate > 0) return { rate: parsedRate, name: r.name, obj: r };
          }
        }
      }

      // 2. Match function name in rate name (e.g. "Nível 2 - Diretor" matches "diretor")
      for (const r of activeRates) {
        const normRateName = normalize(r.name);
        if (normRateName.includes(normFunc) || (normFunc.length >= 4 && normRateName.includes(normFunc.slice(0, -1)))) {
          const parsedRate = this._parseRateNumber(r.rate);
          if (parsedRate > 0) return { rate: parsedRate, name: r.name, obj: r };
        }
      }
    }

    // 3. Fallback: match "colaborador", "padrao", or "nivel 1"
    const defaultRate = activeRates.find(r => {
      const n = normalize(r.name);
      return n.includes('colaborador') || n.includes('padrao') || n.includes('nivel 1');
    }) || activeRates[0];

    if (defaultRate) {
      const parsedDefault = this._parseRateNumber(defaultRate.rate);
      if (parsedDefault > 0) return { rate: parsedDefault, name: defaultRate.name, obj: defaultRate };
    }

    // Absolute fallback
    return { rate: 1.11, name: 'Nível 1 - Colaborador', obj: null };
  },

  switchScope(scope) {
    this._currentScope = scope;
    localStorage.setItem('active_scope', scope);
    const tabPers = document.getElementById('exp-scope-personal');
    const tabTeam = document.getElementById('exp-scope-team');
    if (tabPers && tabTeam) {
      tabPers.classList.toggle('active', scope === 'personal');
      tabTeam.classList.toggle('active', scope !== 'personal');
    }
    const userSel = document.getElementById('filter-user');
    if (userSel) {
      userSel.style.display = (scope === 'personal') ? 'none' : '';
      if (scope === 'personal') userSel.value = '';
    }
    this.loadExpenses();
  },

  async render() {
    const isApproverOrAdmin = ['admin', 'financeiro', 'aprovador'].includes(App.user?.role);
    const isAdminOrFinance = App.user?.role === 'admin' || App.user?.role === 'financeiro';
    const teamScopeName = App.user?.role === 'aprovador' ? 'team' : 'financial';
    const teamScopeLabel = App.user?.role === 'aprovador' ? 'Time' : 'Financeiro';
    
    const savedScope = localStorage.getItem('active_scope');
    if (savedScope) {
      this._currentScope = isApproverOrAdmin ? savedScope : 'personal';
    } else {
      this._currentScope = isAdminOrFinance ? 'financial' : (App.user?.role === 'aprovador' ? 'team' : 'personal');
    }

    const colSpan = isAdminOrFinance ? 10 : 9;
    const isInitialCollapsed = localStorage.getItem('ml_expense_desc_collapsed') !== 'false';
    const savedTab = localStorage.getItem('ml_filter_expenses_tab') || 'pending';
    this.currentTab = savedTab;
    const isPendingTab = this.currentTab === 'pending';

    const monthNames = [
      'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
      'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'
    ];
    let monthOptions = '<option value="">Todos os meses</option>';
    const nowMonth = new Date();
    for (let i = 0; i < 24; i++) {
      const d = new Date(nowMonth.getFullYear(), nowMonth.getMonth() - i, 1);
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const val = `${yyyy}-${mm}`;
      const label = `${monthNames[d.getMonth()]}/${yyyy}`;
      monthOptions += `<option value="${val}">${label}</option>`;
    }

    const el = document.getElementById('page-expenses');
    el.innerHTML = `
      ${isApproverOrAdmin ? `
      <div style="display:flex;justify-content:center;margin-bottom:20px;">
        <div class="tabs" id="expense-scope-tabs" style="margin:0;">
          <div class="tab ${this._currentScope === 'personal' ? 'active' : ''}" id="exp-scope-personal" onclick="ExpensesPage.switchScope('personal')">Pessoal</div>
          <div class="tab ${this._currentScope !== 'personal' ? 'active' : ''}" id="exp-scope-team" onclick="ExpensesPage.switchScope('${teamScopeName}')">${teamScopeLabel}</div>
        </div>
      </div>` : ''}

      <div class="page-header">
        <div>
          <h1 class="page-title">Despesas</h1>
        </div>
        <div class="exp-header-actions" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
          <button class="btn btn-secondary" id="btn-new-km" title="Registrar despesa de quilometragem">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:var(--ml-pink,#e91e8c);flex-shrink:0;"><circle cx="12" cy="10" r="3"/><path d="M12 2a8 8 0 0 0-8 8c0 5.333 8 14 8 14s8-8.667 8-14a8 8 0 0 0-8-8z"/></svg>
            Quilometragem
          </button>
          <button class="btn btn-primary" id="btn-new-expense">＋ Nova Despesa</button>
        </div>
      </div>


      <div class="tabs" id="expense-tabs">
        <div class="tab ${isPendingTab ? 'active' : ''}" data-tab="pending" id="tab-pending">PENDENTES</div>
        <div class="tab" data-tab="all" id="tab-all">TODAS AS DESPESAS</div>
      </div>


      <div class="table-wrapper">
        <div class="filters-bar ${isPendingTab ? 'hide-on-mobile' : ''}" id="expense-filters" data-tab="${this.currentTab}">
          <div class="search-wrapper hide-on-mobile">
            <span class="search-icon">🔍</span>
            <input type="text" class="search-input" id="exp-search" placeholder="Buscar despesa..." />
          </div>
          ${(isAdminOrFinance || App.user?.role === 'aprovador') ? `
          <select class="filter-select" id="filter-user">
            <option value="">Todos os usuários</option>
          </select>` : ''}
          <select class="filter-select" id="filter-status">
            <option value="">Todos os status</option>
            <option value="aguardando_aprovacao">Aguardando Aprovação</option>
            <option value="aprovado">Aprovado</option>
            <option value="rejeitado">Rejeitado</option>
            <option value="aguardando_finalizacao">Aguardando Finalização do Financeiro</option>
            <option value="finalizado">Finalizado pelo Financeiro</option>
            <option value="enviado">Enviado para Pagamento</option>
            <option value="pago">Pago</option>
          </select>
          <select class="filter-select hide-on-mobile" id="filter-category">
            <option value="">Todas as categorias</option>
          </select>
          <select class="filter-select hide-on-mobile" id="filter-cc">
            <option value="">Todos os CCs</option>
          </select>
          <select class="filter-select show-on-mobile" id="filter-month">
            ${monthOptions}
          </select>
          <input type="date" class="filter-select hide-on-mobile" id="filter-date-from" title="Data inicial" />
          <input type="date" class="filter-select hide-on-mobile" id="filter-date-to" title="Data final" />
          <button class="btn btn-sm btn-ghost" id="clear-filters-btn">✕ Limpar</button>
        </div>


        <div class="table-header" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="table-count" id="exp-count">Carregando...</span>
            <span class="table-total" id="exp-total" style="font-size:13px;color:var(--text-3);font-weight:500;"></span>
          </div>
          <div class="table-actions" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            ${(isAdminOrFinance || isApproverOrAdmin) ? `<button class="btn btn-sm btn-success" id="btn-bulk-approve" title="Aprovar despesas selecionadas">✓ Aprovar</button>` : ''}
            ${isAdminOrFinance ? `<button class="btn btn-sm btn-secondary" id="btn-exec-report" title="Exportar despesas selecionadas">⬇ Exportar Selecionados</button>` : ''}
            ${isAdminOrFinance ? `<button class="btn btn-sm btn-primary" id="btn-bulk-sienge" title="Gerar títulos de reembolso no Sienge">Gerar Título</button>` : ''}
            ${isAdminOrFinance ? `<button class="btn btn-sm btn-secondary" id="btn-sync-sienge-payments" title="Consultar parcelas no Sienge e atualizar para 'pago' se quitadas (PG)">🔄 Sincronizar Sienge</button>` : ''}
            <button class="btn btn-sm btn-ghost" id="reload-expenses-btn" title="Recarregar">↻</button>
          </div>
        </div>


        <div style="overflow-x:auto;">
          <table id="expenses-table" class="${isInitialCollapsed ? 'desc-collapsed' : 'desc-expanded'}">
            <thead>
              <tr>
                ${(isAdminOrFinance || isApproverOrAdmin) ? `<th style="width:36px;text-align:center;"><input type="checkbox" id="select-all-exp" /></th>` : ''}
                <th style="width:28px;padding:0 2px;text-align:center;"></th>
                <th class="th-sortable" data-sort="status" style="cursor:pointer;user-select:none;" title="Ordenar por Status">
                  <div style="display:inline-flex;align-items:center;gap:4px;">
                    <span>Status</span>
                    <span class="sort-arrow" style="font-size:10px;opacity:0.3;transition:opacity .15s;">▼</span>
                  </div>
                </th>
                <th class="th-sortable" data-sort="expense_date" style="cursor:pointer;user-select:none;" title="Ordenar por Data">
                  <div style="display:inline-flex;align-items:center;gap:4px;">
                    <span>Data</span>
                    <span class="sort-arrow" style="font-size:10px;opacity:1;transition:opacity .15s;">▼</span>
                  </div>
                </th>
                <th class="th-sortable" data-sort="user_name" style="cursor:pointer;user-select:none;" title="Ordenar por Usuário">
                  <div style="display:inline-flex;align-items:center;gap:4px;">
                    <span>Usuário</span>
                    <span class="sort-arrow" style="font-size:10px;opacity:0.3;transition:opacity .15s;">▼</span>
                  </div>
                </th>
                <th class="th-sortable" data-sort="amount" style="cursor:pointer;user-select:none;" title="Ordenar por Valor">
                  <div style="display:inline-flex;align-items:center;gap:4px;">
                    <span>Valor</span>
                    <span class="sort-arrow" style="font-size:10px;opacity:0.3;transition:opacity .15s;">▼</span>
                  </div>
                </th>
                <th class="th-sortable" data-sort="category_name" style="cursor:pointer;user-select:none;" title="Ordenar por Categoria">
                  <div style="display:inline-flex;align-items:center;gap:4px;">
                    <span>Categoria</span>
                    <span class="sort-arrow" style="font-size:10px;opacity:0.3;transition:opacity .15s;">▼</span>
                  </div>
                </th>
                <th class="th-sortable" data-sort="cost_center" style="cursor:pointer;user-select:none;" title="Ordenar por Centro de Custo">
                  <div style="display:inline-flex;align-items:center;gap:4px;">
                    <span>Centro de Custo</span>
                    <span class="sort-arrow" style="font-size:10px;opacity:0.3;transition:opacity .15s;">▼</span>
                  </div>
                </th>
                <th id="th-despesa">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                    <span>Despesa</span>
                    <button type="button" class="btn-desc-toggle" id="btn-toggle-desc-col" title="${isInitialCollapsed ? 'Expandir descrição' : 'Recolher descrição'}" aria-label="${isInitialCollapsed ? 'Expandir descrição' : 'Recolher descrição'}">
                      <span id="desc-toggle-col-icon" style="display:inline-flex;align-items:center;justify-content:center;pointer-events:none;">
                        ${isInitialCollapsed
                          ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>`
                          : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>`
                        }
                      </span>
                    </button>
                  </div>
                </th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody id="expenses-tbody">
              <tr class="loading-row"><td colspan="${colSpan}">
                <div style="display:flex;align-items:center;justify-content:center;gap:10px;padding:30px;">
                  <div class="spinner" style="border-color:rgba(79,70,229,.2);border-top-color:var(--ml-indigo);"></div> Carregando...
                </div>
              </td></tr>
            </tbody>
          </table>
        </div>
      </div>
    `;


    // Load aux data
    await this._loadAux();


    // Restore filters from localStorage
    const savedStatus = localStorage.getItem('ml_filter_expenses_status') || '';
    const savedCategory = localStorage.getItem('ml_filter_expenses_category') || '';
    const savedCc = localStorage.getItem('ml_filter_expenses_cc') || '';
    const savedDateFrom = localStorage.getItem('ml_filter_expenses_date_from') || '';
    const savedDateTo = localStorage.getItem('ml_filter_expenses_date_to') || '';
    const savedMonth = localStorage.getItem('ml_filter_expenses_month') || '';
    const savedSearch = localStorage.getItem('ml_filter_expenses_search') || '';
    // savedTab is already defined at start of render()
    this.currentTab = savedTab;
    document.querySelectorAll('#expense-tabs .tab').forEach(t => {
      if (t.dataset.tab === this.currentTab) {
        t.classList.add('active');
      } else {
        t.classList.remove('active');
      }
    });
    this._updateTabFilterVisibility();


    // Bind events
    document.getElementById('btn-new-expense').addEventListener('click', () => this.openForm());
    document.getElementById('btn-new-km').addEventListener('click', () => this.openForm(null, { forceKm: true }));
    document.getElementById('reload-expenses-btn').addEventListener('click', () => this.loadExpenses());
    document.getElementById('btn-bulk-approve')?.addEventListener('click', () => this.bulkApproveExpenses());
    document.getElementById('btn-exec-report')?.addEventListener('click', () => this.exportSelected());
    document.getElementById('btn-bulk-sienge')?.addEventListener('click', () => this.bulkSendSienge());
    document.getElementById('btn-sync-sienge-payments')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-sync-sienge-payments');
      const originalText = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '⏳ Sincronizando...';
      try {
        const res = await Api.syncSiengePayments();
        if (res.total_updated > 0) {
          toast(res.message || `${res.total_updated} despesa(s) atualizada(s) para 'pago'!`, 'success');
        } else {
          toast(res.message || 'Todas as despesas no Sienge já estão sincronizadas.', 'info');
        }
        this.loadExpenses();
        DashboardPage.render && DashboardPage.render();
      } catch (err) {
        toast('Erro ao sincronizar com o Sienge: ' + err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = originalText;
      }
    });


    document.querySelectorAll('#expense-tabs .tab').forEach(tab => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('#expense-tabs .tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        this.currentTab = tab.dataset.tab;
        localStorage.setItem('ml_filter_expenses_tab', this.currentTab);
        this._updateTabFilterVisibility();
        this.loadExpenses();
      });
    });


    ['filter-user','filter-status','filter-category','filter-cc','filter-date-from','filter-date-to','filter-month'].forEach(id => {
      document.getElementById(id)?.addEventListener('change', (e) => {
        const key = 'ml_filter_expenses_' + id.replace('filter-', '').replace('-', '_');
        localStorage.setItem(key, e.target.value);
        this.loadExpenses();
      });
    });
    document.getElementById('exp-search').addEventListener('input', debounce((e) => {
      localStorage.setItem('ml_filter_expenses_search', e.target.value);
      this.loadExpenses();
    }, 350));
    document.getElementById('clear-filters-btn').addEventListener('click', () => {
      ['filter-user','filter-status','filter-category','filter-cc','filter-month'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
        localStorage.setItem('ml_filter_expenses_' + id.replace('filter-', '').replace('-', '_'), '');
      });
      ['filter-date-from','filter-date-to'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
        localStorage.setItem('ml_filter_expenses_' + id.replace('filter-', '').replace('-', '_'), '');
      });
      document.getElementById('exp-search').value = '';
      localStorage.setItem('ml_filter_expenses_search', '');
      this.loadExpenses();
    });


    this._tbodyClickBound = false;

    document.querySelectorAll('#expenses-table th.th-sortable').forEach(th => {
      th.addEventListener('click', () => {
        const field = th.dataset.sort;
        if (field) this.handleSort(field);
      });
    });

    document.getElementById('select-all-exp')?.addEventListener('change', (e) => {
      document.querySelectorAll('.exp-checkbox:not(:disabled)').forEach(cb => cb.checked = e.target.checked);
      this._updateSelectionSummary();
    });

    document.getElementById('expenses-tbody')?.addEventListener('change', (e) => {
      if (e.target && e.target.classList.contains('exp-checkbox')) {
        this._updateSelectAllState();
        this._updateSelectionSummary();
      }
    });

    const colBtn = document.getElementById('btn-toggle-desc-col');
    if (colBtn) {
      colBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.toggleDescCollapse(e);
      });
    }

    this._updateTabFilterVisibility();
    this.loadExpenses();
  },

  _updateTabFilterVisibility() {
    const filtersEl = document.getElementById('expense-filters');
    if (!filtersEl) return;
    const isPending = this.currentTab === 'pending';
    filtersEl.classList.toggle('hide-on-mobile', isPending);
    filtersEl.setAttribute('data-tab', this.currentTab);
    if (window.innerWidth <= 768) {
      filtersEl.style.setProperty('display', isPending ? 'none' : 'flex', 'important');
    } else {
      filtersEl.style.removeProperty('display');
    }
    const userSel = document.getElementById('filter-user');
    if (userSel) {
      const isPersonal = (this._currentScope || localStorage.getItem('active_scope') || 'personal') === 'personal';
      userSel.style.display = isPersonal ? 'none' : '';
    }
    if (!this._resizeBound) {
      this._resizeBound = true;
      window.addEventListener('resize', () => {
        if (typeof App !== 'undefined' && App.currentPage === 'expenses') {
          this._updateTabFilterVisibility();
        }
      });
    }
  },


  // Busca os dados auxiliares (categorias, CCs, Sienge, usuários) uma única vez
  // e reaproveita por alguns minutos; chamadas simultâneas (render da página +
  // abertura do formulário) compartilham a mesma requisição em andamento.
  _auxPromise: null,
  _auxFetchedAt: 0,
  _fetchAuxData(force = false) {
    const fresh = this._auxPromise && (Date.now() - this._auxFetchedAt) < 120000;
    if (!force && fresh) return this._auxPromise;
    this._auxFetchedAt = Date.now();
    const p = Promise.all([
      Api.getCategories().catch(() => null),
      Api.getCostCenters().catch(() => null),
      Api.getSiengeCostCenters().catch(() => null),
      Api.getUsers().catch(() => null),
      this.ensureMileageRates().catch(() => []),
    ]).then(res => {
      // Não guarda em cache se alguma lista falhou, para tentar de novo na próxima vez
      if (res.slice(0, 4).some(r => r === null)) this._auxFetchedAt = 0;
      return res.map(r => r || []);
    });
    this._auxPromise = p;
    return p;
  },

  async _loadAux(force = false) {
    try {
      const [categories, costCenters, siengeCcs, users] = await this._fetchAuxData(force);
      this.categories = categories || [];
      this.users = users || [];

      const siengeNameMap = new Map();
      (siengeCcs || []).forEach(sc => {
        if (!sc) return;
        const key = String(sc.code || sc.id).trim();
        if (sc.name) siengeNameMap.set(key, sc.name);
      });

      const ccMap = new Map();
      (costCenters || []).forEach(c => {
        if (!c) return;
        const key = String(c.code || c.id).trim();
        const siengeName = siengeNameMap.get(key) || siengeNameMap.get(String(c.id).trim()) || siengeNameMap.get(String(c.code).trim());
        const name = siengeName || c.name;
        const active = c.active !== false && c.active !== 0 && c.active !== 'false' && c.active !== '0';
        
        if (active) {
          ccMap.set(key, {
            id: c.id,
            code: c.code || String(c.id),
            name: name
          });
        }
      });

      const localOverrides = (window._db && window._db.sienge_cost_centers) ? window._db.sienge_cost_centers : [];

      this.costCenters = Array.from(ccMap.values()).filter(c => {
        if (!c || c.active === false) return false;
        if (String(c.code || c.id).trim() === '70131') return false;
        const found = localOverrides.find(lc => {
          const lcKey = String(lc.id || lc.code).trim();
          const cCode = String(c.code || '').trim();
          const cId = String(c.id || '').trim();
          return lcKey === cCode || lcKey === cId;
        });

        if (found && (found.active === false || found.active === 0 || found.active === 'false' || found.active === '0')) {
          return false;
        }
        return true;
      }).sort((a, b) => (a.code || '').localeCompare(b.code || '', undefined, { numeric: true }));

      const userSel = document.getElementById('filter-user');
      if (userSel) {
        userSel.innerHTML = '<option value="">Todos os usuários</option>';
        if (Array.isArray(this.users)) {
          this.users.forEach(u => {
            userSel.innerHTML += `<option value="${u.id}">${escHtml(u.name || u.email)}</option>`;
          });
        }
        const savedUser = localStorage.getItem('ml_filter_expenses_user');
        if (savedUser) userSel.value = savedUser;
      }

      const catSel = document.getElementById('filter-category');
      if (catSel) {
        catSel.innerHTML = '<option value="">Todas as Categorias</option>';
        this.categories.forEach(c => {
          catSel.innerHTML += `<option value="${c.id}">${escHtml(c.icon)} ${escHtml(c.name)}</option>`;
        });
      }

      const ccSel = document.getElementById('filter-cc');
      if (ccSel) {
        ccSel.innerHTML = '<option value="">Todos os CCs</option>';
        this.costCenters.forEach(cc => {
          ccSel.innerHTML += `<option value="${cc.id}">${cc.code ? escHtml(cc.code) + ' | ' : ''}${escHtml(cc.name)}</option>`;
        });
      }
    } catch (e) { /* ignore */ }
  },


  async loadExpenses() {
    const isAdminOrFinance = App.user?.role === 'admin' || App.user?.role === 'financeiro';
    const colSpan = isAdminOrFinance ? 10 : 9;

    const selectAllEl = document.getElementById('select-all-exp');
    if (selectAllEl) selectAllEl.checked = false;

    const tbody = document.getElementById('expenses-tbody');
    tbody.innerHTML = `<tr class="loading-row"><td colspan="${colSpan}">
      <div style="display:flex;align-items:center;justify-content:center;gap:10px;padding:30px;">
        <div class="spinner" style="border-color:rgba(79,70,229,.2);border-top-color:var(--ml-indigo);"></div> Carregando...
      </div></td></tr>`;


    try {
      this._updateTabFilterVisibility();
      const isApproverOrAdmin = ['admin', 'financeiro', 'aprovador'].includes(App.user?.role);
      const scope = isApproverOrAdmin ? (this._currentScope || localStorage.getItem('active_scope') || 'personal') : 'personal';
      const isPersonal = scope === 'personal' || scope === 'pessoal';
      const userVal = isPersonal ? '' : (document.getElementById('filter-user')?.value || '');
      const monthVal = document.getElementById('filter-month')?.value || '';
      let dateFrom = document.getElementById('filter-date-from')?.value || '';
      let dateTo = document.getElementById('filter-date-to')?.value || '';

      if (monthVal && (!dateFrom && !dateTo || window.innerWidth <= 768)) {
        const [y, m] = monthVal.split('-').map(Number);
        dateFrom = `${monthVal}-01`;
        const lastDay = new Date(y, m, 0).getDate();
        dateTo = `${monthVal}-${String(lastDay).padStart(2, '0')}`;
      }

      const params = {
        scope: scope,
        pending_only: this.currentTab === 'pending',
        user_id: userVal || undefined,
        status: document.getElementById('filter-status').value,
        category_id: document.getElementById('filter-category').value,
        cost_center_id: document.getElementById('filter-cc').value,
        date_from: dateFrom,
        date_to: dateTo,
      };


      const data = await Api.getExpenses(params);
      let expenses = data.items || [];
      this.loadedExpenses = expenses;

      if (!isPersonal && userVal) {
        expenses = expenses.filter(e => String(e.user_id) === String(userVal));
      }

      if (this.currentTab === 'pending') {
        const userRole = App.user?.role;
        if (isPersonal) {
          expenses = expenses.filter(e => 
            e.status === 'aguardando_aprovacao' || 
            e.status === 'aguardando_finalizacao' || 
            e.status === 'rejeitado'
          );
        } else if (userRole === 'financeiro') {
          // Financeiro apenas "Aguardando Finalização do Financeiro" e "Finalizado pelo Financeiro"
          expenses = expenses.filter(e => 
            e.status === 'aguardando_finalizacao' || 
            e.status === 'aprovado' || 
            e.status === 'finalizado'
          );
        } else if (userRole === 'aprovador') {
          // Aprovadores apenas "Aguardando Aprovação" ou "Rejeitado"
          expenses = expenses.filter(e => 
            e.status === 'aguardando_aprovacao' || 
            e.status === 'rejeitado'
          );
        } else if (userRole === 'admin') {
          // Administrador: visão completa de todas as pendências
          expenses = expenses.filter(e => 
            e.status === 'aguardando_aprovacao' || 
            e.status === 'aguardando_finalizacao' || 
            e.status === 'aprovado' || 
            e.status === 'finalizado' || 
            e.status === 'rejeitado'
          );
        } else {
          // Usuário comum: apenas despesas com pendência
          expenses = expenses.filter(e => 
            e.status === 'aguardando_aprovacao' || 
            e.status === 'aguardando_finalizacao' || 
            e.status === 'rejeitado'
          );
        }
      }


      // Client-side search
      const search = document.getElementById('exp-search').value.toLowerCase();
      if (search) {
        expenses = expenses.filter(e =>
          e.description?.toLowerCase().includes(search) ||
          e.user_name?.toLowerCase().includes(search) ||
          e.category_name?.toLowerCase().includes(search) ||
          e.cost_center_name?.toLowerCase().includes(search) ||
          e.cost_center_code?.toLowerCase().includes(search)
        );
      }

      this.currentFilteredExpenses = this._sortExpenses(expenses);
      this._updateSortHeaders();
      this._updateSelectionSummary();

      if (this.currentFilteredExpenses.length === 0) {
        tbody.innerHTML = `<tr><td colspan="${colSpan}"><div class="empty-state">
          <span class="empty-icon">📋</span><p>Nenhuma despesa encontrada</p>
        </div></td></tr>`;
        return;
      }

      tbody.innerHTML = this.currentFilteredExpenses.map(e => this._rowHTML(e)).join('');
      this._bindRowEvents();
      this._initDescCollapseState();
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="${colSpan}"><div class="empty-state">
        <span class="empty-icon">⚠️</span><p>Erro ao carregar: ${escHtml(err.message)}</p>
      </div></td></tr>`;
    }
  },


  _initDescCollapseState() {
    const isCollapsed = localStorage.getItem('ml_expense_desc_collapsed') !== 'false';
    this._setDescCollapse(isCollapsed);
  },

  _setDescCollapse(collapsed) {
    const table = document.getElementById('expenses-table');
    if (!table) return;
    localStorage.setItem('ml_expense_desc_collapsed', collapsed ? 'true' : 'false');

    if (collapsed) {
      table.classList.add('desc-collapsed');
      table.classList.remove('desc-expanded');
    } else {
      table.classList.remove('desc-collapsed');
      table.classList.add('desc-expanded');
    }

    const colBtn = document.getElementById('btn-toggle-desc-col');
    const colIcon = document.getElementById('desc-toggle-col-icon');
    if (colBtn) {
      colBtn.title = collapsed ? 'Expandir descrição' : 'Recolher descrição';
      colBtn.setAttribute('aria-label', colBtn.title);
    }
    if (colIcon) {
      colIcon.innerHTML = collapsed
        ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>`
        : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>`;
    }
  },

  _lastToggleTime: 0,
  toggleDescCollapse(e) {
    if (e) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    }
    const now = Date.now();
    if (now - this._lastToggleTime < 250) return;
    this._lastToggleTime = now;

    const isCurrentlyCollapsed = localStorage.getItem('ml_expense_desc_collapsed') !== 'false';
    this._setDescCollapse(!isCurrentlyCollapsed);
  },

  handleSort(field) {
    if (this.sortField === field) {
      this.sortDirection = this.sortDirection === 'asc' ? 'desc' : 'asc';
    } else {
      this.sortField = field;
      this.sortDirection = (field === 'expense_date' || field === 'amount') ? 'desc' : 'asc';
    }

    this._updateSortHeaders();
    this.applySortAndRender();
  },

  applySortAndRender() {
    const tbody = document.getElementById('expenses-tbody');
    if (!tbody) return;

    if (!this.currentFilteredExpenses || this.currentFilteredExpenses.length === 0) {
      return;
    }

    // Preserve checked state
    const checkedBoxes = [...document.querySelectorAll('.exp-checkbox:checked')];
    const checkedIds = new Set(checkedBoxes.map(cb => parseInt(cb.value)));

    this.currentFilteredExpenses = this._sortExpenses(this.currentFilteredExpenses);
    tbody.innerHTML = this.currentFilteredExpenses.map(e => this._rowHTML(e, checkedIds)).join('');

    this._initDescCollapseState();
    this._updateSelectionSummary();
    this._updateSelectAllState();
  },

  _updateSortHeaders() {
    const headers = document.querySelectorAll('#expenses-table th.th-sortable');
    headers.forEach(th => {
      const field = th.dataset.sort;
      const arrowEl = th.querySelector('.sort-arrow');
      if (!arrowEl) return;
      if (field === this.sortField) {
        arrowEl.textContent = this.sortDirection === 'asc' ? '▲' : '▼';
        arrowEl.style.opacity = '1';
        arrowEl.style.color = 'var(--text-1)';
        th.style.color = 'var(--text-1)';
      } else {
        arrowEl.textContent = '▼';
        arrowEl.style.opacity = '0.3';
        arrowEl.style.color = 'inherit';
        th.style.color = 'inherit';
      }
    });
  },

  _sortExpenses(list) {
    if (!Array.isArray(list)) return [];
    const field = this.sortField || 'expense_date';
    const dir = this.sortDirection === 'asc' ? 1 : -1;

    return [...list].sort((a, b) => {
      let res = 0;
      switch (field) {
        case 'status': {
          const valA = (STATUS_LABELS[a.status] || a.status || '').toLowerCase();
          const valB = (STATUS_LABELS[b.status] || b.status || '').toLowerCase();
          res = valA.localeCompare(valB, 'pt-BR', { sensitivity: 'base' }) * dir;
          break;
        }
        case 'expense_date': {
          const valA = a.expense_date || '';
          const valB = b.expense_date || '';
          res = valA.localeCompare(valB) * dir;
          break;
        }
        case 'user_name': {
          const valA = (a.user_name || '').toLowerCase();
          const valB = (b.user_name || '').toLowerCase();
          res = valA.localeCompare(valB, 'pt-BR', { sensitivity: 'base' }) * dir;
          break;
        }
        case 'amount': {
          const valA = Number(a.amount) || 0;
          const valB = Number(b.amount) || 0;
          res = (valA - valB) * dir;
          break;
        }
        case 'category_name': {
          const valA = (a.category_name || '').toLowerCase();
          const valB = (b.category_name || '').toLowerCase();
          res = valA.localeCompare(valB, 'pt-BR', { sensitivity: 'base' }) * dir;
          break;
        }
        case 'cost_center': {
          const valA = ((a.cost_center_code || '') + ' ' + (a.cost_center_name || '')).trim().toLowerCase();
          const valB = ((b.cost_center_code || '') + ' ' + (b.cost_center_name || '')).trim().toLowerCase();
          res = valA.localeCompare(valB, 'pt-BR', { sensitivity: 'base', numeric: true }) * dir;
          break;
        }
        default:
          res = 0;
      }
      if (res === 0) {
        return (Number(b.id) || 0) - (Number(a.id) || 0);
      }
      return res;
    });
  },

  _updateSelectionSummary() {
    const countEl = document.getElementById('exp-count');
    const totalEl = document.getElementById('exp-total');
    if (!countEl) return;

    const expenses = this.currentFilteredExpenses || [];
    const totalCount = expenses.length;
    const totalAmount = expenses.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);

    const checkedBoxes = [...document.querySelectorAll('.exp-checkbox:checked')];
    const checkedIds = new Set(checkedBoxes.map(cb => parseInt(cb.value)));
    const selectedExpenses = expenses.filter(e => checkedIds.has(e.id));
    const selectedCount = selectedExpenses.length;
    const selectedTotal = selectedExpenses.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);

    if (selectedCount > 0) {
      countEl.innerHTML = `<strong>${selectedCount}</strong> de ${totalCount} selecionada${selectedCount > 1 ? 's' : ''}`;
      if (totalEl) {
        totalEl.innerHTML = `• Total: <strong>${fmt(selectedTotal)}</strong>`;
        totalEl.title = `Total selecionado: ${fmt(selectedTotal)} | Total da lista (${totalCount} despesas): ${fmt(totalAmount)}`;
      }
    } else {
      countEl.innerHTML = `<strong>${totalCount}</strong> despesa${totalCount !== 1 ? 's' : ''}`;
      if (totalEl) {
        totalEl.innerHTML = `• Total: <strong>${fmt(totalAmount)}</strong>`;
        totalEl.title = `Total da lista (${totalCount} despesas): ${fmt(totalAmount)}`;
      }
    }
  },

  _updateSelectAllState() {
    const selectAll = document.getElementById('select-all-exp');
    if (!selectAll) return;
    const enabledBoxes = [...document.querySelectorAll('.exp-checkbox:not(:disabled)')];
    const allChecked = enabledBoxes.length > 0 && enabledBoxes.every(cb => cb.checked);
    selectAll.checked = allChecked;
  },

  _rowHTML(e, checkedIds = null) {
    const isAdminOrFinance = App.user?.role === 'admin' || App.user?.role === 'financeiro';
    const isAdmin = App.user?.role === 'admin';
    const isFinance = App.user?.role === 'financeiro';
    const isApprover = App.user?.role === 'aprovador';
    const isSelf = e.user_id === App.user?.id;

    const isLockedFromEdit = e.status === 'enviado' || e.status === 'pago';
    const isFinalized = e.status === 'finalizado' || isLockedFromEdit;

    // Editar: Somente o criador da própria despesa (se não finalizada/paga) ou o Administrador (com exceção do adm, nenhum usuário pode editar despesa de outro)
    const canEdit = !isLockedFromEdit && (
      isAdmin ||
      (!isFinalized && isSelf)
    );

    const canApprove = (isAdmin || (isApprover && !isSelf)) &&
                       e.status === 'aguardando_aprovacao';

    // Recusar:
    // - Administrador pode recusar em aguardando_aprovacao, aguardando_finalizacao ou aprovado
    // - Financeiro pode recusar durante a finalização (aguardando_finalizacao ou aprovado)
    // - Aprovador SÓ pode recusar enquanto a despesa estiver aguardando aprovação (nunca após aprovada!)
    const canReject = isAdmin
      ? (e.status === 'aguardando_aprovacao' || e.status === 'aguardando_finalizacao' || e.status === 'aprovado')
      : (isFinance
          ? (e.status === 'aguardando_finalizacao' || e.status === 'aprovado')
          : (isApprover && !isSelf && e.status === 'aguardando_aprovacao')
        );

    const canFinalize = isAdminOrFinance && (e.status === 'aguardando_finalizacao' || e.status === 'aprovado');
    const canPay = false;
    const canDelete = (isSelf || isAdminOrFinance);
    const canResubmit = e.status === 'rejeitado' && (isSelf || isAdminOrFinance);

    let statusTooltip = '';
    let statusExtraClass = '';

    if (e.status === 'finalizado') {
      if (e.sienge_title) {
        statusTooltip = `Título Sienge ${e.sienge_title}`;
      } else {
        statusTooltip = 'Pendente criar título no Sienge';
        statusExtraClass = 'pendente-titulo';
      }
    } else if (e.status === 'enviado') {
      statusTooltip = e.sienge_title ? `Título Sienge ${e.sienge_title}` : 'Enviado para o Sienge';
    } else if (e.status === 'pago') {
      const pDate = e.paid_at ? fmtDate(e.paid_at) : (e.updated_at ? fmtDate(e.updated_at) : '');
      const tInfo = e.sienge_title ? ` (Título Sienge ${e.sienge_title})` : '';
      statusTooltip = pDate ? `Pagamento realizado em ${pDate}${tInfo}` : `Pagamento realizado${tInfo}`;
    }

    const receipt = e.receipt_path
      ? `<span class="receipt-icon" title="Ver comprovante" style="cursor:pointer;" onclick="ExpensesPage.viewReceipt('${escHtml((e.receipt_path || '').replace(/\\/g, '/'))}')">📎</span>`
      : (e.category_requires_nf ? '<span title="NF obrigatória!" style="color:var(--amber);">⚠️</span>' : '');

    const kmDupMsg = e.duplicate_tooltip || ((e.audit_alerts || []).find(a => String(a).startsWith('Possível despesa duplicada')));
    let auditTooltip = '';
    if (e.has_alcohol && e.is_duplicate) {
      auditTooltip = kmDupMsg ? `Auditoria: Bebida alcoólica e ${kmDupMsg}` : 'Auditoria: Bebida alcoólica e cupom duplicado detectados';
    } else if (e.has_alcohol) {
      auditTooltip = 'Auditoria: Item suspeito de bebida alcoólica detectado';
    } else if (e.is_km_duplicate || kmDupMsg) {
      auditTooltip = kmDupMsg || 'Possível despesa duplicada: mesma cidade de partida, destino e data';
    } else if (e.is_duplicate) {
      auditTooltip = 'Auditoria: Cupom suspeito de duplicidade detectado';
    } else if (e.audit_alerts && e.audit_alerts.length > 0) {
      auditTooltip = `Auditoria: ${e.audit_alerts[0]}`;
    }
    const auditBadge = auditTooltip
      ? `<span title="${escHtml(auditTooltip)}" style="color:#ef4444;font-size:16px;line-height:1;cursor:help;display:inline-block;" data-tooltip="${escHtml(auditTooltip)}">🚨</span>`
      : '';

    const alertTooltip = e.is_corrected
      ? 'Despesa corrigida'
      : (e.edited_after_approval ? 'Parcela editada após autorização' : '');
    const alertBadge = alertTooltip
      ? `<span title="${alertTooltip}" style="color:#eab308;font-size:16px;line-height:1;cursor:help;display:inline-block;" data-tooltip="${alertTooltip}">⚠️</span>`
      : '';

    let impAlertTooltip = '';
    if (e.created_by_admin_name && e.approved_by_admin_name) {
      impAlertTooltip = `Despesa criada e aprovada pelo Administrador (${escHtml(e.created_by_admin_name)}) no modo 'Ver como'`;
    } else if (e.created_by_admin_name || e.created_by_admin_id) {
      impAlertTooltip = `Despesa criada pelo Administrador (${escHtml(e.created_by_admin_name || 'Administrador')}) no modo 'Ver como'`;
    } else if (e.approved_by_admin_name || e.approved_by_admin_id) {
      impAlertTooltip = `Despesa aprovada pelo Administrador (${escHtml(e.approved_by_admin_name || 'Administrador')}) no modo 'Ver como'`;
    }
    const impAlertBadge = impAlertTooltip
      ? `<span title="${impAlertTooltip}" style="font-size:15px;line-height:1;cursor:help;display:inline-block;" data-tooltip="${impAlertTooltip}">👁️</span>`
      : '';

    const isStatusWaitingApp = e.status === 'aguardando_aprovacao';
    const isStatusApproved = e.status === 'aprovado';
    const isStatusFinalized = e.status === 'finalizado';
    const isStatusWaitingFin = e.status === 'aguardando_finalizacao';
    const isStatusRejected = e.status === 'rejeitado';

    let isSelectable = false;
    let checkboxTitle = '';

    if (isApprover && !isAdminOrFinance) {
      isSelectable = isStatusWaitingApp && !isSelf;
      checkboxTitle = isStatusWaitingApp
        ? (isSelf ? 'Você não pode aprovar sua própria despesa' : 'Selecionar despesa para aprovação em lote')
        : 'Apenas despesas aguardando aprovação podem ser selecionadas';
    } else if (isAdminOrFinance) {
      isSelectable = isStatusWaitingApp || isStatusApproved || isStatusWaitingFin || isStatusFinalized;
      checkboxTitle = isStatusRejected
        ? 'Despesas rejeitadas não podem ser selecionadas'
        : (isStatusWaitingApp
          ? 'Selecionar despesa para aprovação em lote'
          : (isStatusApproved || isStatusWaitingFin
            ? 'Selecionar despesa para exportação ou finalização'
            : (isStatusFinalized
              ? 'Selecionar despesa finalizada para exportação ou gerar título'
              : 'Selecionar despesa')));
    }

    const checkboxDisabled = !isSelectable ? 'disabled style="cursor:not-allowed;opacity:0.35;"' : '';
    const isChecked = checkedIds && checkedIds.has(e.id);

    let displayDesc = e.description || '';
    const catNameLower = (e.category_name || '').toLowerCase();
    const isKmExpense = catNameLower.includes('quilometragem') || catNameLower.includes('km') || catNameLower.includes('viagem') || (displayDesc.toLowerCase().startsWith('quilometragem:'));
    if (isKmExpense) {
      let kmObservation = '';
      if (e.notes) {
        let rawNotes = e.notes;
        const taxIdx = rawNotes.indexOf(" · Taxa R$");
        kmObservation = taxIdx !== -1 ? rawNotes.substring(0, taxIdx).trim() : (rawNotes.startsWith("Taxa R$") ? "" : rawNotes.trim());
      }
      if (kmObservation) {
        displayDesc = kmObservation;
      } else if (displayDesc.toLowerCase().startsWith('quilometragem:')) {
        const matchKm = displayDesc.match(/\((\d+(?:\.\d+)?\s*km.*?\))/i);
        displayDesc = matchKm ? `Quilometragem ${matchKm[0]}` : 'Quilometragem';
      }
    }

    return `
      <tr data-id="${e.id}" class="expense-row">
        ${(isAdminOrFinance || isApprover) ? `<td class="col-check hide-on-mobile" style="width:36px;text-align:center;"><input type="checkbox" class="exp-checkbox" value="${e.id}" data-status="${e.status}" title="${checkboxTitle}" ${checkboxDisabled} ${isChecked ? 'checked' : ''} /></td>` : ''}
        <td class="col-alerts" style="width:36px;padding:0 2px;text-align:center;">
          <div style="display:inline-flex;align-items:center;justify-content:center;gap:2px;">
            ${auditBadge}
            ${alertBadge}
            ${impAlertBadge}
          </div>
        </td>
        <td class="col-status" ${statusTooltip ? `title="${escHtml(statusTooltip)}" style="cursor:help;"` : ''}>
          ${statusBadge(e.status, statusTooltip, statusExtraClass)}
        </td>
        <td class="col-date">${fmtDate(e.expense_date)}</td>
        <td class="col-user">
          <div style="display:flex;align-items:center;gap:8px;">
            <div style="width:28px;height:28px;border-radius:50%;background:linear-gradient(135deg,var(--ml-indigo),var(--ml-lilac));display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;color:white;flex-shrink:0;">${initials(e.user_name)}</div>
            <div style="min-width:0;">
              <div style="display:flex;align-items:center;gap:6px;">
                <span style="font-size:13px;font-weight:600;">${escHtml(e.user_name)}</span>
                ${receipt}
              </div>
            </div>
          </div>
        </td>
        <td class="col-amount amount-cell">${fmt(e.amount)}</td>
        <td class="col-category">${escHtml(e.category_name)}</td>
        <td class="col-cc" style="font-size:12px;color:var(--text-3);">${escHtml(e.cost_center_code)} ${escHtml(e.cost_center_name)}</td>
        <td class="col-despesa"><span class="expense-description" title="${escHtml(e.description || displayDesc)}">${escHtml(displayDesc)}</span></td>
        <td class="col-actions">
          <div class="td-actions">
            ${(auditBadge || alertBadge || impAlertBadge) ? `
              <div class="mobile-alerts-badge" onclick="ExpensesPage.viewExpense(${e.id})" style="margin-right:auto;display:inline-flex;align-items:center;gap:4px;padding:4px 8px;background:#fef2f2;border:1.5px solid #fca5a5;border-radius:8px;box-shadow:0 1px 3px rgba(239,68,68,0.12);cursor:pointer;" title="${escHtml(auditTooltip || alertTooltip || impAlertTooltip)}">
                ${auditBadge}
                ${alertBadge}
                ${impAlertBadge}
                <span style="font-size:11px;font-weight:800;color:#dc2626;letter-spacing:0.02em;">Alerta</span>
              </div>
            ` : ''}
            <button class="action-btn" title="Ver detalhes" data-action="view" data-id="${e.id}">👁</button>
            ${canApprove ? `
              <button class="action-btn success" title="Aprovar" data-action="approve" data-id="${e.id}">✔</button>
            ` : ''}
            ${canReject ? `
              <button class="action-btn danger" title="Recusar despesa" data-action="reject" data-id="${e.id}">✘</button>
            ` : ''}
            ${canFinalize ? `<button class="action-btn hide-on-mobile" title="Finalizar despesa" data-action="finalize" data-id="${e.id}" style="color:var(--purple);">🏁</button>` : ''}
            ${canResubmit ? `<button class="action-btn hide-on-mobile" title="Reenviar" data-action="resubmit" data-id="${e.id}" style="color:var(--amber);">↩</button>` : ''}
            ${canEdit ? `<button class="action-btn" title="Editar despesa" data-action="edit" data-id="${e.id}"><svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--ml-indigo)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;"><path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg></button>` : ''}
            ${canDelete ? `
              <button class="action-btn danger" title="Excluir despesa" data-action="delete" data-id="${e.id}">
                <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;">
                  <line x1="18" y1="6" x2="6" y2="18"></line>
                  <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
              </button>
            ` : ''}
          </div>
        </td>
      </tr>`;
  },

  _bindRowEvents() {
    if (this._tbodyClickBound) return;
    const tbody = document.getElementById('expenses-tbody');
    if (!tbody) return;
    tbody.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const { action, id } = btn.dataset;
      await this._handleAction(action, parseInt(id));
    });
    this._tbodyClickBound = true;
  },


  async _handleAction(action, id) {
    const actions = {
      view: () => this.viewExpense(id),
      edit: () => this.openForm(id),
      delete: () => Modal.confirm('Excluir despesa', 'Tem certeza que deseja excluir esta despesa?', async () => {
        try { await Api.deleteExpense(id); toast('Despesa excluída', 'success'); this.loadExpenses(); }
        catch (err) { toast(err.message, 'error'); }
      }, true),
      submit: () => this._transition(id, () => Api.submitExpense(id), 'Despesa submetida com sucesso!'),
      send: () => this._transition(id, () => Api.sendExpense(id), 'Enviado para aprovação!'),
      approve: () => Modal.confirm('Aprovar despesa', 'Confirmar aprovação desta despesa?', () =>
        this._transition(id, () => Api.approveExpense(id), 'Despesa aprovada!')),
      reject: () => this._openRejectModal(id),
      finalize: () => Modal.confirm('Finalizar despesa', 'Confirmar a finalização desta despesa?', () =>
        this._transition(id, () => Api.finalizeExpense(id), 'Despesa finalizada com sucesso!')),
      pay: () => Modal.confirm('Finalizar despesa', 'Confirmar a finalização e o pagamento desta despesa?', () =>
        this._transition(id, () => Api.payExpense(id), 'Despesa finalizada com sucesso!')),
      resubmit: () => this._transition(id, () => Api.resubmitExpense(id), 'Despesa reenviada!'),
      'send-sienge': () => Modal.confirm('Enviar para o Sienge', 'Confirma o envio para o Sienge?', async () => {
        try {
          const res = await Api.sendExpenseToSienge(id);
          toast(res.message || `Título nº ${res.title_number} gerado com sucesso`, 'success');
          this.loadExpenses();
          DashboardPage.render && DashboardPage.render();
        } catch (err) {
          toast(err.message, 'error');
        }
      }),
      'check-sienge': async () => {
        try {
          const res = await Api.checkSiengePayment(id);
          if (res.updated) {
            toast(res.message || 'Parcela quitada no Sienge (PG)! Despesa atualizada para Pago.', 'success');
          } else {
            toast(res.message || `Situação da parcela no Sienge: ${res.situation || 'Pendente'}`, 'info');
          }
          this.loadExpenses();
          DashboardPage.render && DashboardPage.render();
        } catch (err) {
          toast('Erro ao consultar Sienge: ' + err.message, 'error');
        }
      },
      'pay-sienge': () => Modal.confirm('Baixa de Pagamento', 'Confirma a baixa do pagamento para esta despesa?', async () => {
        try {
          const res = await Api.payExpenseSienge(id);
          toast(res.message || 'Pagamento registrado com sucesso!', 'success');
          this.loadExpenses();
          DashboardPage.render && DashboardPage.render();
        } catch (err) {
          toast(err.message, 'error');
        }
      }),
    };
    if (actions[action]) await actions[action]();
  },


  async _transition(id, apiFn, successMsg) {
    try {
      await apiFn();
      toast(successMsg, 'success');
      this.loadExpenses();
      DashboardPage.render && DashboardPage.render();
    } catch (err) {
      toast(err.message, 'error');
    }
  },


  async _openRejectModal(id) {
    const exp = (this.loadedExpenses || []).find(e => e.id === id);
    const isAdmin = App.user?.role === 'admin';
    const isApprover = App.user?.role === 'aprovador';
    const isSelf = exp && exp.user_id === App.user?.id;

    if (exp && isApprover && !isAdmin) {
      if (isSelf || exp.status !== 'aguardando_aprovacao') {
        toast('Aprovadores só podem recusar despesas pendentes de aprovação.', 'warning');
        return;
      }
    }

    let reasons = [];
    try {
      reasons = await Api.getRejectionReasons();
    } catch(e) {
      reasons = (window._db && window._db.rejection_reasons) ? window._db.rejection_reasons : [];
    }

    if (!reasons || reasons.length === 0) {
      reasons = [
        { id: 1, label: 'Despesa duplicada' },
        { id: 2, label: 'Comprovante ilegível' },
        { id: 3, label: 'Despesa incompleta' },
        { id: 4, label: 'Despesa fora da política' }
      ];
    }

    const activeReasons = reasons.filter(r => r.active !== false);

    const html = `
      <div class="field" style="margin-bottom:16px;">
        <label for="reject-reason-select" style="font-weight:600;font-size:14px;color:var(--text-1);margin-bottom:6px;display:block;">Motivo da rejeição *</label>
        <select id="reject-reason-select" class="form-control" style="width:100%;padding:10px 12px;border:1.5px solid var(--border);border-radius:8px;font-size:14px;background:var(--surface);color:var(--text-1);outline:none;cursor:pointer;">
          <option value="">Selecione um motivo cadastrado...</option>
          ${activeReasons.map(r => `<option value="${escHtml(r.label)}">${escHtml(r.label)}</option>`).join('')}
          <option value="__outro__">Outro motivo...</option>
        </select>
      </div>
      <div class="field" id="reject-details-wrap" style="margin-bottom:8px;">
        <label for="reject-reason-details" style="font-weight:600;font-size:13px;color:var(--text-2);margin-bottom:6px;display:block;">Observações / Detalhes adicionais</label>
        <textarea id="reject-reason-details" rows="3" placeholder="Descreva observações ou detalhes adicionais sobre a reprovação..." style="width:100%;padding:10px;border:1.5px solid var(--border);border-radius:8px;font-family:inherit;font-size:14px;resize:vertical;outline:none;background:var(--surface);color:var(--text-1);box-sizing:border-box;"></textarea>
      </div>
    `;

    Modal.open('Rejeitar despesa', html,
      `<button class="btn btn-secondary" onclick="Modal.close()">Cancelar</button>
       <button class="btn btn-danger" id="reject-confirm-btn">Rejeitar</button>`
    );

    const sel = document.getElementById('reject-reason-select');
    const details = document.getElementById('reject-reason-details');

    document.getElementById('reject-confirm-btn').addEventListener('click', async () => {
      const selectedOption = sel ? sel.value : '';
      const customDetails = details ? details.value.trim() : '';

      let finalReason = '';
      if (selectedOption === '__outro__') {
        if (!customDetails) {
          toast('Por favor, descreva o motivo da rejeição no campo de texto.', 'warning');
          details?.focus();
          return;
        }
        finalReason = customDetails;
      } else if (selectedOption) {
        finalReason = customDetails ? `${selectedOption} - ${customDetails}` : selectedOption;
      } else if (customDetails) {
        finalReason = customDetails;
      } else {
        toast('Selecione ou informe o motivo da rejeição.', 'warning');
        sel?.focus();
        return;
      }

      Modal.close();
      await this._transition(id, () => Api.rejectExpense(id, finalReason), 'Despesa rejeitada com sucesso!');
    });
  },


  async viewExpense(id) {
    try {
      const e = await Api.getExpense(id);
      const flowStatuses = ['aguardando_aprovacao','aguardando_finalizacao','finalizado','enviado','pago'];
      let normStatus = e.status === 'rejeitado' ? 'aguardando_aprovacao' : e.status;
      if (normStatus === 'rascunho' || normStatus === 'a_enviar') normStatus = 'aguardando_aprovacao';
      if (normStatus === 'aprovado') normStatus = 'aguardando_finalizacao';
      const currentIdx = flowStatuses.indexOf(normStatus);


      const flowHTML = flowStatuses.map((s, i) => {
        let dotClass = '';
        if (i < currentIdx) {
          dotClass = 'done';
        } else if (i === currentIdx) {
          if (e.status === 'rejeitado') dotClass = 'rejected';
          else if (s === 'pago') dotClass = 'done';
          else dotClass = 'current';
        }
        return `
          <div class="flow-step">
            <div class="flow-dot ${dotClass}"></div>
            <span class="flow-step-label ${i <= currentIdx ? 'active' : ''}">${STATUS_LABELS[s] || s}</span>
          </div>
          ${i < flowStatuses.length - 1 ? `<div class="flow-line ${i < currentIdx ? 'done' : ''}"></div>` : ''}
        `;
      }).join('');


      const viewStatusTooltip = (e.status === 'finalizado' && !e.sienge_title) ? 'Pendente criar título no Sienge' : (e.sienge_title ? `Título Sienge ${e.sienge_title}` : '');
      const viewStatusClass = (e.status === 'finalizado' && !e.sienge_title) ? 'pendente-titulo' : '';

      const html = `
        <div class="expense-detail">
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
            ${statusBadge(e.status === 'aprovado' ? 'aguardando_finalizacao' : e.status, viewStatusTooltip, viewStatusClass)}
            <span class="detail-amount">${fmt(e.amount)}</span>
          </div>


          <div class="detail-section">
            <h4>Fluxo de Aprovação</h4>
            <div class="flow-steps">${flowHTML}</div>
          </div>


          ${(e.edited_after_approval || e.is_corrected) ? `
          <div class="detail-section" style="border-left:4px solid #eab308;background:rgba(234,179,8,0.08);padding:14px 16px;border-radius:8px;margin-bottom:16px;">
            <div style="display:flex;align-items:center;gap:8px;font-weight:700;color:#ca8a04;font-size:14px;margin-bottom:8px;">
              <span style="font-size:18px;">⚠️</span> ${e.is_corrected ? 'Despesa corrigida' : 'Parcela editada após autorização'}
            </div>
            ${(e.edit_history && e.edit_history.length > 0) ? `
              <div style="display:flex;flex-direction:column;gap:8px;">
                ${e.edit_history.map(h => `
                  <div style="background:var(--surface);padding:10px 12px;border-radius:6px;border:1px solid var(--border);">
                    <div style="font-size:12px;font-weight:600;color:var(--text-3);margin-bottom:4px;">
                      Alterado por <strong>${escHtml(h.user_name || 'Usuário')}</strong> em ${escHtml(h.date || '')}:
                    </div>
                    <ul style="margin:0;padding-left:18px;font-size:13px;color:var(--text-1);line-height:1.4;">
                      ${(h.changes || []).map(c => `<li>${escHtml(c)}</li>`).join('')}
                    </ul>
                  </div>
                `).join('')}
              </div>
            ` : `
              <p style="font-size:13px;color:var(--text-2);margin:0;">Esta despesa foi modificada e retornou para o fluxo de aprovação.</p>
            `}
          </div>` : ''}


          ${(e.created_by_admin_name || e.approved_by_admin_name || e.rejected_by_admin_name || e.finalized_by_admin_name ) ? `
          <div class="detail-section" style="border-left:4px solid #6366f1;background:rgba(99,102,241,0.08);padding:14px 16px;border-radius:8px;margin-bottom:16px;">
            <div style="font-weight:700;color:#4338ca;font-size:14px;margin-bottom:8px;">
              Ações Realizadas no Modo "Ver Como"
            </div>
            <ul style="margin:0;padding-left:18px;font-size:13px;color:var(--text-1);line-height:1.5;">
              ${e.created_by_admin_name ? `<li><strong>Lançamento:</strong> realizado pelo administrador <strong>${escHtml(e.created_by_admin_name)}</strong></li>` : ''}
              ${e.approved_by_admin_name ? `<li><strong>Aprovação:</strong> realizada pelo administrador <strong>${escHtml(e.approved_by_admin_name)}</strong></li>` : ''}
              ${e.rejected_by_admin_name ? `<li><strong>Reprovação:</strong> realizada pelo administrador <strong>${escHtml(e.rejected_by_admin_name)}</strong></li>` : ''}
              ${e.finalized_by_admin_name ? `<li><strong>Finalização:</strong> realizada pelo administrador <strong>${escHtml(e.finalized_by_admin_name)}</strong></li>` : ''}
            </ul>
            <div style="font-size:11.5px;color:var(--text-3);margin-top:6px;">
              Registrado para fins de auditoria, transparência e controle administrativo.
            </div>
          </div>` : ''}

          ${(e.has_alcohol || e.is_duplicate || (e.audit_alerts && e.audit_alerts.length > 0)) ? `
          <div class="detail-section" style="border-left:4px solid #ef4444;background:rgba(239,68,68,0.06);padding:14px 16px;border-radius:8px;margin-bottom:16px;">
            <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
              <div style="font-weight:700;color:#b91c1c;font-size:14px;display:flex;align-items:center;gap:6px;">
                <span style="font-size:18px;">⚠️</span> ${(e.is_km_duplicate || (e.category_name || '').toLowerCase().includes('quilometragem')) ? 'Auditoria de Quilometragem' : 'Auditoria do Comprovante (Azure AI)'}
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                ${e.has_alcohol ? '<span style="background:#fee2e2;color:#b91c1c;font-weight:700;font-size:11px;padding:2px 8px;border-radius:12px;border:1px solid #fca5a5;">Bebida Alcoólica</span>' : ''}
                ${e.is_duplicate ? `<span style="background:#fef3c7;color:#b45309;font-weight:700;font-size:11px;padding:2px 8px;border-radius:12px;border:1px solid #fcd34d;">${e.is_km_duplicate ? 'Possível Duplicidade' : 'Cupom Duplicado'}</span>` : ''}
              </div>
            </div>
            ${(e.audit_alerts && e.audit_alerts.length > 0) ? `
              <ul style="margin:0;padding-left:18px;font-size:13px;color:#991b1b;line-height:1.5;">
                ${e.audit_alerts.map(a => `<li>${escHtml(a)}</li>`).join('')}
              </ul>
            ` : ''}
            ${e.receipt_access_key ? `<div style="font-size:12px;color:var(--text-3);margin-top:6px;font-family:monospace;">Chave NFC-e: ${escHtml(e.receipt_access_key)}</div>` : ''}
            ${e.receipt_cnpj ? `<div style="font-size:12px;color:var(--text-3);font-family:monospace;">CNPJ do Estabelecimento: ${escHtml(e.receipt_cnpj)}</div>` : ''}
          </div>` : ''}

          <div class="detail-section">
            <h4>Dados da Despesa</h4>
            <div class="detail-row"><span class="detail-key">Descrição</span><span class="detail-value">${escHtml(e.description)}</span></div>
            <div class="detail-row"><span class="detail-key">Data</span><span class="detail-value">${fmtDate(e.expense_date)}</span></div>
            <div class="detail-row"><span class="detail-key">Categoria</span><span class="detail-value">${escHtml(e.category_name)}</span></div>
            ${(e.toll_amount > 0 && e.toll_amount < e.amount && /quilometragem|km/i.test(e.category_name || '')) ? `
            <div class="detail-row"><span class="detail-key">Quilometragem</span><span class="detail-value">${fmt(e.amount - e.toll_amount)}</span></div>
            <div class="detail-row"><span class="detail-key">Pedágio</span><span class="detail-value">${fmt(e.toll_amount)}</span></div>
            ` : ''}
            <div class="detail-row"><span class="detail-key">Centro de Custo</span><span class="detail-value">${escHtml(e.cost_center_code)} | ${escHtml(e.cost_center_name)}</span></div>
            ${e.notes ? `<div class="detail-row"><span class="detail-key">Observações</span><span class="detail-value">${escHtml(e.notes)}</span></div>` : ''}
          </div>


          <div class="detail-section" style="border-left:3px solid var(--ml-indigo);">
            <h4 style="text-transform:uppercase;color:var(--text-3);font-size:12px;letter-spacing:0.5px;">Solicitante</h4>
            <div class="detail-row"><span class="detail-key">Nome</span><span class="detail-value">${escHtml(e.user_name)}</span></div>
            <div class="detail-row"><span class="detail-key">E-mail</span><span class="detail-value">${escHtml(e.user_email)}</span></div>
            <div class="detail-row"><span class="detail-key">Criado em</span><span class="detail-value">${fmtDateTime(e.created_at)}</span></div>
            ${(e.created_by_admin_name || e.created_by_admin_id) ? `
            <div class="detail-row" style="background:#eef2ff;padding:6px 10px;border-radius:6px;margin-top:6px;">
              <span class="detail-key" style="color:#4338ca;font-weight:700;">Lançado por (Ver como)</span>
              <span class="detail-value" style="color:#4338ca;font-weight:700;">Administrador: ${escHtml(e.created_by_admin_name || 'Administrador')}</span>
            </div>` : ''}
          </div>


          ${(e.approver_name || e.approved_at) ? `
          <div class="detail-section" style="border-left:3px solid var(--green);">
            <h4 style="text-transform:uppercase;color:var(--green);font-size:12px;letter-spacing:0.5px;">Aprovação</h4>
            <div class="detail-row"><span class="detail-key">Aprovado por</span><span class="detail-value">${escHtml(e.approver_name || 'Aprovador')}</span></div>
            <div class="detail-row"><span class="detail-key">Data</span><span class="detail-value">${fmtDateTime(e.approved_at)}</span></div>
            ${(e.approved_by_admin_name || e.approved_by_admin_id) ? `
            <div class="detail-row" style="background:#ecfdf5;padding:6px 10px;border-radius:6px;margin-top:6px;">
              <span class="detail-key" style="color:#047857;font-weight:700;">Aprovado por (Ver como)</span>
              <span class="detail-value" style="color:#047857;font-weight:700;">Administrador: ${escHtml(e.approved_by_admin_name || 'Administrador')}</span>
            </div>` : ''}
          </div>` : ''}


          ${(e.rejection_reason || e.status === 'rejeitado') ? `
          <div class="detail-section" style="border-left:3px solid var(--red);">
            <h4 style="text-transform:uppercase;color:var(--red);font-size:12px;letter-spacing:0.5px;">Reprovação</h4>
            <div class="detail-row"><span class="detail-key">Reprovado por</span><span class="detail-value">${escHtml(e.rejecter_name || 'Aprovador / Administrador')}</span></div>
            <div class="detail-row"><span class="detail-key">Motivo</span><span class="detail-value" style="color:var(--red-text);">${escHtml(e.rejection_reason || 'Sem motivo informado')}</span></div>
            <div class="detail-row"><span class="detail-key">Data</span><span class="detail-value">${fmtDateTime(e.rejected_at || e.updated_at)}</span></div>
            ${(e.rejected_by_admin_name || e.rejected_by_admin_id) ? `
            <div class="detail-row" style="background:#fef2f2;padding:6px 10px;border-radius:6px;margin-top:6px;">
              <span class="detail-key" style="color:#b91c1c;font-weight:700;">Reprovado por (Ver como)</span>
              <span class="detail-value" style="color:#b91c1c;font-weight:700;">Administrador: ${escHtml(e.rejected_by_admin_name || 'Administrador')}</span>
            </div>` : ''}
          </div>` : ''}


          ${(e.finalizer_name || e.finalized_at || ['aguardando_finalizacao','finalizado','enviado','pago'].includes(e.status)) ? `
          <div class="detail-section" style="border-left:3px solid var(--purple);">
            <h4 style="text-transform:uppercase;color:var(--purple);font-size:12px;letter-spacing:0.5px;">Finalização</h4>
            <div class="detail-row"><span class="detail-key">Finalizado por</span><span class="detail-value">${escHtml(e.finalizer_name || 'Administrador')}</span></div>
            <div class="detail-row"><span class="detail-key">Data</span><span class="detail-value">${fmtDateTime(e.finalized_at || e.updated_at)}</span></div>
            ${(e.finalized_by_admin_name || e.finalized_by_admin_id) ? `
            <div class="detail-row" style="background:#faf5ff;padding:6px 10px;border-radius:6px;margin-top:6px;">
              <span class="detail-key" style="color:#6b21a8;font-weight:700;">Finalizado por (Ver como)</span>
              <span class="detail-value" style="color:#6b21a8;font-weight:700;">Administrador: ${escHtml(e.finalized_by_admin_name || 'Administrador')}</span>
            </div>` : ''}
          </div>` : ''}


          ${(e.sienge_title || e.status === 'enviado') ? `
          <div class="detail-section" style="border-left:3px solid #dc2626;background:rgba(220,38,38,0.04);padding:14px 16px;border-radius:8px;">
            <h4 style="text-transform:uppercase;color:#dc2626;font-size:12px;letter-spacing:0.5px;">Sienge — Título de Pagamento</h4>
            <div class="detail-row"><span class="detail-key">Título Gerado</span><span class="detail-value" style="font-weight:700;color:#dc2626;">nº ${escHtml(e.sienge_title || '-')}</span></div>
            ${e.sienge_sender_name ? `<div class="detail-row"><span class="detail-key">Enviado por</span><span class="detail-value">${escHtml(e.sienge_sender_name)}</span></div>` : ''}
            ${e.sienge_sent_at ? `<div class="detail-row"><span class="detail-key">Data de Envio</span><span class="detail-value">${fmtDateTime(e.sienge_sent_at)}</span></div>` : ''}
          </div>` : ''}


          ${(e.paid_at || e.status === 'pago') ? `
          <div class="detail-section" style="border-left:3px solid #16a34a;background:rgba(22,163,74,0.04);padding:14px 16px;border-radius:8px;">
            <h4 style="text-transform:uppercase;color:#16a34a;font-size:12px;letter-spacing:0.5px;">Pagamento</h4>
            <div class="detail-row"><span class="detail-key">Data do Pagamento</span><span class="detail-value">${fmtDateTime(e.paid_at || e.updated_at)}</span></div>
          </div>` : ''}


          <div class="detail-section">
            <h4>Comprovante</h4>
            ${e.receipt_path
              ? `<button type="button" onclick="ExpensesPage.viewReceipt('${escHtml((e.receipt_path || '').replace(/\\/g, '/'))}')" class="btn btn-sm btn-secondary" style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">📎 Ver comprovante</button>`
              : `<div style="display:flex;align-items:center;gap:10px;">
                   <span style="color:var(--text-4);font-size:13px;">Nenhum comprovante anexado</span>
                   <button class="btn btn-sm btn-secondary" id="upload-receipt-btn-${id}">📤 Anexar</button>
                 </div>`
            }
          </div>
        </div>
      `;


      const canCheckSienge = (e.status === 'enviado' || e.status === 'pago' || e.sienge_title);
      const footerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;width:100%;gap:10px;flex-wrap:wrap;">
          <div>
            ${canCheckSienge ? `<button type="button" class="btn btn-secondary btn-sm" id="check-sienge-btn-${id}">🔄 Consultar Situação no Sienge</button>` : ''}
          </div>
          <button class="btn btn-primary btn-sm" onclick="Modal.close()">Fechar</button>
        </div>
      `;

      Modal.open(`Despesa #${String(id).padStart(6,'0')}`, html,
        footerHTML,
        { size: 'lg' }
      );

      const checkSiengeBtn = document.getElementById(`check-sienge-btn-${id}`);
      if (checkSiengeBtn) {
        checkSiengeBtn.addEventListener('click', async () => {
          checkSiengeBtn.disabled = true;
          checkSiengeBtn.innerHTML = '⏳ Consultando...';
          try {
            const res = await Api.checkSiengePayment(id);
            if (res.updated) {
              toast(res.message || 'Parcela quitada no Sienge (PG)! Despesa atualizada para Pago.', 'success');
              this.loadExpenses();
              DashboardPage.render && DashboardPage.render();
              this.viewExpense(id);
            } else {
              toast(res.message || `Situação da parcela no Sienge: ${res.situation || 'Pendente'}`, 'info');
              checkSiengeBtn.disabled = false;
              checkSiengeBtn.innerHTML = '🔄 Consultar Situação no Sienge';
            }
          } catch (err) {
            toast('Erro ao consultar Sienge: ' + err.message, 'error');
            checkSiengeBtn.disabled = false;
            checkSiengeBtn.innerHTML = '🔄 Consultar Situação no Sienge';
          }
        });
      }


      // Bind upload button if present
      const uploadBtn = document.getElementById(`upload-receipt-btn-${id}`);
      if (uploadBtn) {
        uploadBtn.addEventListener('click', () => {
          const inp = document.createElement('input');
          inp.type = 'file';
          inp.accept = 'image/*,application/pdf';
          inp.onchange = async () => {
            if (!inp.files[0]) return;
            try {
              const compressed = await ExpensesPage.compressImageIfNeeded(inp.files[0]);
              await Api.uploadReceipt(id, compressed);
              toast('Comprovante anexado!', 'success');
              Modal.close();
              this.loadExpenses();
            } catch (err) { toast(err.message, 'error'); }
          };
          inp.click();
        });
      }
    } catch (err) {
      toast('Erro ao carregar despesa: ' + err.message, 'error');
    }
  },


  async openForm(id = null, opts = {}) {
    // Carrega tudo em paralelo (antes era sequencial) e reaproveita os dados
    // auxiliares já buscados pela página de despesas.
    await Promise.all([
      this._loadAux(),
      this.ensureMileageRates(true),
      this.loadSavedAddresses(),
    ]);

    let expense = null;
    if (id) {
      try {
        expense = await Api.getExpense(id);
        if (expense && (expense.status === 'enviado' || expense.status === 'pago')) {
          toast('Despesas com status "Enviado para Pagamento" ou "Pago" não podem ser editadas.', 'warning');
          return;
        }
        if (expense && App.user?.role !== 'admin' && expense.user_id !== App.user?.id) {
          toast('Apenas o criador da despesa ou o administrador podem editá-la.', 'error');
          return;
        }
      } catch(e) { toast(e.message, 'error'); return; }
    }


    const cats = (this.categories || []).filter(c => c && c.active !== false);
    const seenCodes = new Set();
    const ccs = (this.costCenters || []).filter(c => {
      const isActive = c && c.active !== false && c.active !== 0 && c.active !== 'false' && c.active !== '0';
      if (!isActive) return false;
      const key = String(c.code || c.id).trim();
      if (seenCodes.has(key)) return false;
      seenCodes.add(key);
      return true;
    });
    this._kmMap = null;   // reset leaflet map reference
    this._kmData = null;  // reset km calculation result
    this._editingExpenseUserId = expense ? expense.user_id : null;
    this._editingExpenseUser = expense ? {
      id: expense.user_id,
      job_function_id: expense.user_job_function_id,
      job_function_name: expense.user_job_function_name
    } : null;
    this._currentAuditData = expense ? {
      alertas: expense.audit_alerts || [],
      has_alcohol: Boolean(expense.has_alcohol),
      is_duplicate: Boolean(expense.is_duplicate),
      cnpj: expense.receipt_cnpj || '',
      chaveAcesso: expense.receipt_access_key || '',
      hora: expense.receipt_time || ''
    } : null;


    let originVal = "";
    let destVal = "";
    let roundTripVal = false;
    let kmNotesVal = "";

    if (expense && expense.notes) {
      let rawNotes = expense.notes;
      const taxIdx = rawNotes.indexOf(" · Taxa R$");
      if (taxIdx !== -1) {
        kmNotesVal = rawNotes.substring(0, taxIdx).trim();
      } else if (rawNotes.startsWith("Taxa R$")) {
        kmNotesVal = "";
      } else {
        kmNotesVal = rawNotes.trim();
      }
    }

    if (expense && expense.description && (expense.description.startsWith("Quilometragem:") || expense.description.startsWith("quilometragem:"))) {
      const desc = expense.description;
      const match = desc.match(/Quilometragem:\s*(.*?)\s*→\s*(.*?)\s*\((\d+(?:\.\d+)?)\s*km\)/i);
      if (match) {
        originVal = match[1].trim();
        destVal = match[2].trim();
      }
      if (desc.includes("Ida e Volta") || desc.includes("ida e volta")) {
        roundTripVal = true;
      }
    }


    this._activeFavorite = null;
    this._favoriteChangeDismissed = false;

    const isFormImpersonated = Boolean(sessionStorage.getItem('ml_impersonator_token'));
    const isAppEnvironment = (() => {
      const isMobileDevice = /Android|iPhone|iPad|iPod|Windows Phone|webOS|BlackBerry|Opera Mini|IEMobile|Mobile/i.test(navigator.userAgent || '');
      const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
      return isMobileDevice || (isStandalone && window.innerWidth <= 1024 && ('ontouchstart' in window || navigator.maxTouchPoints > 0));
    })();
    const isNewReceiptExpense = !id && !opts.forceKm && isAppEnvironment;

    const html = `
      <!-- ETAPA 1: Visor da Câmera com Auto-Capture Inteligente -->
      <div id="camera-step-wrap" style="display:${isNewReceiptExpense ? 'block' : 'none'};">
        <div class="camera-step-container">
          <div class="camera-viewport-wrap" id="camera-viewport-wrap">
            <video id="camera-video-preview" class="camera-video-elem" autoplay playsinline muted></video>
            
            <div class="camera-status-pill" id="camera-status-pill">
              🎯 Aponte para o cupom dentro da moldura
            </div>

            <div class="camera-guide-overlay">
              <div class="camera-guide-box state-searching" id="camera-guide-box">
                <div class="camera-corner top-left"></div>
                <div class="camera-corner top-right"></div>
                <div class="camera-corner bottom-left"></div>
                <div class="camera-corner bottom-right"></div>
              </div>
            </div>

            <div class="camera-flash-overlay" id="camera-flash-overlay"></div>
          </div>

          <div class="camera-actions-bar">
            <button type="button" id="btn-manual-capture" class="btn camera-btn-capture">
              📸 Tirar Foto
            </button>
            <button type="button" id="btn-camera-gallery" class="btn btn-secondary camera-btn-gallery">
              📁 Galeria / Arquivo
            </button>
          </div>

          <a href="javascript:void(0)" id="btn-skip-photo" class="camera-manual-link">
            ✍️ Preencher manualmente sem foto
          </a>
        </div>
      </div>

      <!-- ETAPA 2: Formulário com Dados da Despesa -->
      <div id="expense-fields-step" style="display:${isNewReceiptExpense ? 'none' : 'block'};">
        <div class="form-grid">
          ${isFormImpersonated ? `
          <div class="field span-2" style="background:#eef2ff;border:1.5px solid #c7d2fe;border-radius:8px;padding:12px 14px;display:flex;align-items:center;gap:12px;margin-bottom:6px;">
            <span style="font-size:24px;">👁️</span>
            <div style="font-size:13px;color:#3730a3;line-height:1.4;">
              <strong>Modo "Ver como" ativo:</strong> Esta despesa será vinculada ao perfil de <strong>${escHtml(App.user?.name || 'Usuário')}</strong> e constará registrada com o alerta de lançamento pelo Administrador.
            </div>
          </div>` : ''}

          <div class="field span-2 required" id="ef-receipt-wrap">
            <label style="font-weight:600;display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
              <span>Comprovante (Foto ou PDF)</span>
              <span id="receipt-status-badge" style="display:${expense?.receipt_path ? 'inline-block' : 'none'};font-size:12px;color:var(--ml-indigo);font-weight:700;">✅ Anexado</span>
            </label>

            <div id="receipt-upload-buttons" style="display:${expense?.receipt_path ? 'none' : 'flex'};gap:10px;flex-wrap:wrap;">
              <button type="button" id="btn-step2-retake" class="btn btn-secondary btn-sm show-on-mobile" style="align-items:center;gap:6px;padding:8px 14px;font-size:13px;border-radius:8px;font-weight:600;">
                📷 Abrir Câmera
              </button>
              <button type="button" id="btn-pick-file" class="btn btn-secondary btn-sm" style="display:inline-flex;align-items:center;gap:6px;padding:8px 14px;font-size:13px;border-radius:8px;font-weight:600;">
                📁 Escolher Arquivo / Galeria
              </button>
            </div>

            <input type="file" id="ef-receipt-gallery" accept="image/jpeg,image/png,image/webp,application/pdf" style="display:none;" />
            <input type="file" id="ef-receipt" style="display:none;" />

            <div id="receipt-preview-box" style="display:${expense?.receipt_path ? 'flex' : 'none'};margin-top:10px;padding:10px 14px;background:var(--bg-hover,#F8FAFC);border:1px solid var(--border,#E2E8F0);border-radius:10px;align-items:center;justify-content:space-between;gap:10px;">
              <div style="display:flex;align-items:center;gap:10px;min-width:0;">
                <img id="receipt-thumb" src="${(expense?.receipt_path && !expense.receipt_path.toLowerCase().endsWith('.pdf')) ? (expense.receipt_path.startsWith('http') ? expense.receipt_path : `/uploads/${expense.receipt_path}`) : ''}" style="width:42px;height:42px;object-fit:cover;border-radius:6px;display:${(expense?.receipt_path && !expense.receipt_path.toLowerCase().endsWith('.pdf')) ? 'block' : 'none'};border:1px solid var(--border);" />
                <span id="receipt-pdf-icon" style="font-size:24px;display:${(expense?.receipt_path && expense.receipt_path.toLowerCase().endsWith('.pdf')) ? 'inline-block' : 'none'};">📄</span>
                <div style="min-width:0;">
                  <div id="receipt-filename" style="font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text-1);">${escHtml(expense?.receipt_path ? expense.receipt_path.split('/').pop() : '')}</div>
                  <div id="receipt-filesize" style="font-size:11px;color:var(--text-3);">${expense?.receipt_path ? 'Comprovante salvo' : ''}</div>
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:8px;">
                <button type="button" id="btn-retake-photo" class="btn btn-sm btn-secondary" style="font-size:12px;padding:5px 10px;display:inline-flex;align-items:center;gap:4px;">
                  ${isAppEnvironment ? '🔄 Refazer Foto' : '🔄 Alterar Comprovante'}
                </button>
                <button type="button" id="btn-remove-receipt" class="btn btn-sm btn-ghost" style="color:var(--red);font-size:12px;padding:5px 8px;" title="Remover comprovante">✕ Remover</button>
              </div>
            </div>

            <div id="ocr-loading" style="display:none;font-size:13px;color:var(--ml-indigo);margin-top:10px;padding:10px 14px;background:#eef2ff;border-radius:8px;border:1px solid #c7d2fe;">
              <span class="spinner" style="width:14px;height:14px;border-width:2px;display:inline-block;vertical-align:middle;margin-right:8px;"></span>
              <strong>Lendo comprovante com IA do Azure...</strong> Extraindo dados e auditando irregularidades...
            </div>

            <div id="audit-alerts-banner" style="display:${(expense?.audit_alerts && expense.audit_alerts.length > 0) ? 'block' : 'none'};margin-top:12px;padding:12px 14px;border-radius:8px;background:#fef2f2;border:1px solid #fecaca;color:#991b1b;font-size:13px;">
              <div style="font-weight:700;display:flex;align-items:center;gap:6px;margin-bottom:6px;">
                <span style="font-size:16px;">⚠️</span> Alertas de Auditoria do Comprovante
              </div>
              <ul id="audit-alerts-list" style="margin:0;padding-left:20px;line-height:1.5;">
                ${(expense?.audit_alerts && expense.audit_alerts.length > 0) ? expense.audit_alerts.map(a => `<li>${escHtml(a)}</li>`).join('') : ''}
              </ul>
              <div style="font-size:11.5px;color:#7f1d1d;margin-top:6px;">
                Você ainda pode submeter a despesa caso se trate de uma justificativa autorizada ou falso positivo, mas as informações de auditoria ficarão registradas para análise do aprovador e do financeiro.
              </div>
            </div>
          </div>
          <div class="field span-2 required" id="ef-provider-wrap">
            <label for="ef-provider">Fornecedor</label>
            <input type="text" id="ef-provider" placeholder="Nome do local / fornecedor" value="${escHtml(expense?.provider || '')}" />
          </div>
          <div class="field required">
            <label for="ef-category">Categoria</label>
            <select id="ef-category" onchange="ExpensesPage._onCategoryChange()" ${opts.forceKm ? 'disabled style="opacity:.75;cursor:not-allowed;"' : ''}>
              <option value="">Selecione...</option>
              ${cats.map(c => `<option value="${c.id}"
                data-limit="${c.daily_limit || ''}"
                data-nf="${c.requires_nf}"
                data-maxdays="${c.max_days || ''}"
                data-name="${escHtml(c.name)}"
                ${(opts.forceKm && c.name.toLowerCase().includes('quilometragem')) ? 'selected' : (expense?.category_id === c.id ? 'selected' : '')}
              >${escHtml(c.icon)} ${escHtml(c.name)}</option>`).join('')}
            </select>
          </div>
          <div class="field required">
            <label for="ef-cc">Centro de Custo</label>
            <select id="ef-cc">
              <option value="">Selecione...</option>
              ${ccs.map(cc => `<option value="${cc.id}" ${String(expense?.cost_center_id) === String(cc.id) ? 'selected' : ''}>${cc.code ? escHtml(cc.code) + ' | ' : ''}${escHtml(cc.name)}</option>`).join('')}
            </select>
          </div>
          <div class="field required">
            <label for="ef-date">Data da Despesa</label>
            <input type="date" id="ef-date" value="${expense?.expense_date || new Date().toISOString().slice(0,10)}" />
          </div>


          <!-- Campos padrão (ocultos quando Quilometragem) -->
          <div class="field required" id="ef-amount-wrap">
            <label for="ef-amount">Valor (R$)</label>
            <input type="text" id="ef-amount" placeholder="R$ 0,00" value="${expense?.amount ? expense.amount.toFixed(2).replace('.', ',') : ''}" />
          </div>
          <div class="field span-2 required" id="ef-desc-wrap">
            <label for="ef-description">Descrição</label>
            <textarea id="ef-description" rows="3" placeholder="Descreva a despesa..." maxlength="500" style="width:100%;min-height:75px;resize:vertical;">${escHtml(expense?.description || '')}</textarea>
          </div>
        </div>


        <!-- Bloco Quilometragem (oculto por padrão) -->
        <div id="km-block" style="display:none;margin-top:12px;">
          <div class="form-grid">
            <div class="field required span-2">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px; flex-wrap:wrap; gap:4px;">
                <label for="km-origin" style="margin:0;">📍 Ponto Inicial</label>
                <button class="btn btn-ghost btn-sm" type="button" id="btn-locate-origin" style="padding: 2px 6px; font-size: 12px; font-weight: 600; color: var(--ml-indigo); display: flex; align-items: center; gap: 4px; border: 1px solid var(--border); border-radius: 4px; background: white; cursor: pointer; transition: 0.2s;">
                  📍 Localizar minha posição
                </button>
              </div>
              <div style="position:relative; width:100%;">
                <input type="text" id="km-origin"
                  style="width:100%;"
                  placeholder="Ex: Avenida Vital Brasil, São Paulo, SP"
                  autocomplete="off"
                  value="${escHtml(originVal)}" />
                <div id="km-origin-suggestions" class="autocomplete-dropdown hidden"></div>
              </div>
            </div>
            <div class="field required span-2">
              <label for="km-dest">🏁 Ponto Final</label>
              <div style="position:relative; width:100%;">
                <input type="text" id="km-dest"
                  style="width:100%;"
                  placeholder="Ex: Rua Emílio Trevisani, 50, Bauru, SP"
                  autocomplete="off"
                  value="${escHtml(destVal)}" />
                <div id="km-dest-suggestions" class="autocomplete-dropdown hidden"></div>
              </div>
              <div id="km-dest-fav-prompt" class="km-fav-prompt" style="display:none;"></div>
            </div>
            <div class="field required span-2" style="margin-top:8px;">
              <label for="km-notes">📝 Observação da Despesa</label>
              <textarea id="km-notes" rows="2" placeholder="Informe a observação / motivo do deslocamento..." style="width:100%;" required>${escHtml(kmNotesVal)}</textarea>
            </div>
            <div class="field span-2" style="display:flex;align-items:center;gap:10px;margin-top:10px;background:#f8fafc;padding:10px 14px;border-radius:8px;border:1px solid #e2e8f0;">
              <input type="checkbox" id="km-roundtrip" style="width:18px!important;height:18px!important;min-width:18px;min-height:18px;margin:0!important;cursor:pointer;flex-shrink:0;" ${roundTripVal ? 'checked' : ''} />
              <label for="km-roundtrip" style="font-weight:600;margin:0;cursor:pointer;font-size:13.5px;color:var(--text-1);line-height:1.3;">🔄 Trajeto de ida e volta (dobrar valor)</label>
            </div>

            <!-- Card de Pedágio (exibido apenas se detectado na rota pelo Azure Maps) -->
            <div id="km-toll-card" class="field span-2" style="display:none;margin-top:10px;background:#fffbeb;border:1.5px solid #fde68a;border-radius:10px;padding:12px 14px;">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
                <div style="font-weight:700;font-size:13.5px;color:#92400e;display:flex;align-items:center;gap:6px;">
                  <span>🛣️</span>
                  <span>Pedágio identificado na rota</span>
                </div>
                <span id="km-toll-badge" style="font-size:11px;font-weight:700;background:#fef3c7;color:#b45309;padding:2px 8px;border-radius:12px;border:1px solid #fcd34d;">Azure Maps</span>
              </div>
              <p id="km-toll-notice" style="font-size:12px;color:#78350f;margin:0 0 10px 0;line-height:1.4;">
                O Azure Maps identificou as praças de pedágio no trajeto. Informe o valor unitário de ida de cada praça (comprovante dispensado; caso isenta, mantenha R$ 0,00).
              </p>
              
              <!-- Lista de praças com campos individuais (sem botão de exclusão) -->
              <div id="km-toll-points-list" style="display:none;margin:0 0 10px 0;padding:10px 14px;background:#fff;border-radius:8px;border:1px solid #fde68a;"></div>

              <!-- Fallback para quando não houver praças nominais identificadas -->
              <div id="km-toll-general-input-wrap" style="display:none;margin-bottom:8px;">
                <label for="km-toll-input" style="font-size:12px;font-weight:600;color:#92400e;margin-bottom:3px;display:block;">Valor do Pedágio (R$)</label>
                <input type="text" id="km-toll-input" placeholder="0,00" style="width:120px;font-size:14px;font-weight:700;color:#1e293b;padding:6px 10px;border-radius:6px;border:1px solid #f59e0b;background:#fff;" />
              </div>

              <!-- Barra de resumo dos pedágios -->
              <div id="km-toll-summary-bar" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;background:#fef3c7;border-radius:8px;border:1px solid #fde68a;flex-wrap:wrap;">
                <div id="km-toll-summary-text" style="font-size:12px;font-weight:600;color:#92400e;">
                  Subtotal ida: R$ 0,00
                </div>
                <div id="km-toll-total-badge" style="font-size:13px;font-weight:800;color:#b45309;">
                  Total pedágios: R$ 0,00
                </div>
              </div>

              <!-- Banner discreto de detecção de alteração de pedágio em relação ao favorito -->
              <div id="km-toll-fav-update-banner" style="display:none;margin-top:10px;padding:10px 14px;background:#fef3c7;border:1.5px solid #f59e0b;border-radius:8px;">
                <div style="font-size:12px;color:#92400e;line-height:1.4;margin-bottom:8px;">
                  <span>⚠️</span> Valor de pedágio alterado em relação ao favorito <strong id="km-toll-fav-name">[Nome do Favorito]</strong>. Deseja salvar este novo valor no endereço favorito?
                </div>
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                  <button type="button" class="btn btn-sm btn-primary" id="btn-update-fav-tolls" style="font-size:12px;padding:5px 12px;background:#d97706;border-color:#b45309;">
                    Sim, atualizar favorito
                  </button>
                  <button type="button" class="btn btn-sm btn-secondary" id="btn-dismiss-fav-tolls" style="font-size:12px;padding:5px 10px;">
                    Não
                  </button>
                </div>
              </div>
            </div>
          </div>


          <!-- Indicador visual de carregamento da rota via Azure Maps -->
          <div id="km-loading-indicator"
            style="display:none;margin-top:12px;padding:10px 14px;background:#f0fdf4;border:1.5px solid #86efac;border-radius:8px;color:#15803d;font-size:13px;font-weight:600;align-items:center;gap:8px;justify-content:center;">
            <span style="display:inline-block;width:14px;height:14px;border:2px solid #16a34a;border-top-color:transparent;border-radius:50%;animation:kmSpin 0.8s linear infinite;"></span>
            <span>Calculando trajeto e pedágios automaticamente via Azure Maps...</span>
          </div>


          <p id="km-error" style="color:var(--red);font-size:13px;margin-top:6px;"></p>


          <!-- Leaflet map -->
          <div id="km-map"
            style="height:240px;margin-top:14px;border-radius:10px;overflow:hidden;
                   border:1.5px solid var(--border);display:none;">
          </div>


          <!-- Resultados calculados -->
          <div id="km-results" style="display:none;margin-top:14px;">
            <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;">
              <div class="detail-section" style="text-align:center;padding:14px;">
                <div style="font-size:11px;font-weight:700;text-transform:uppercase;color:var(--text-4);margin-bottom:4px;">Distância</div>
                <div style="font-size:20px;font-weight:800;color:var(--text-1);" id="km-dist">—</div>
              </div>
              <div class="detail-section" style="text-align:center;padding:14px;">
                <div style="font-size:11px;font-weight:700;text-transform:uppercase;color:var(--text-4);margin-bottom:4px;">Valor/km</div>
                <div style="font-size:20px;font-weight:800;color:var(--text-1);" id="km-rate">—</div>
              </div>
              <div class="detail-section" style="text-align:center;padding:14px;background:var(--ml-light);">
                <div style="font-size:11px;font-weight:700;text-transform:uppercase;color:var(--ml-indigo);margin-bottom:4px;">Total</div>
                <div style="font-size:20px;font-weight:800;color:var(--ml-indigo);" id="km-total">—</div>
              </div>
            </div>
            <div id="km-breakdown" style="display:none;margin-top:8px;"></div>
          </div>
        </div>


        <div id="nf-warning" class="nf-warning hidden">
          ⚠️ Esta categoria requer Nota Fiscal. Lembre-se de anexar o comprovante.
        </div>
        <div id="limit-warning" class="nf-warning hidden" style="background:var(--blue-bg);border-color:#BFDBFE;color:var(--blue-text);">
          ℹ️ <span id="limit-warning-text"></span>
        </div>
        <div id="ef-error" class="login-error hidden" style="margin-top:12px;"></div>
      </div>
    `;


    const footer = `
      <button class="btn btn-secondary" onclick="Modal.close()">Cancelar</button>
      <button class="btn btn-primary" id="save-submit-btn" style="display:${isNewReceiptExpense ? 'none' : 'inline-flex'};">${id ? '💾 Salvar e Enviar' : '📤 Salvar e Enviar'}</button>
    `;


    Modal.open(id ? `Editar Despesa #${String(id).padStart(6,'0')}` : 'Nova Despesa', html, footer, { size: 'lg' });


    // Trigger category change to show warnings / km block for pre-filled
    if (expense || opts.forceKm) this._onCategoryChange();


    // Km calculate button (se presente)
    document.getElementById('km-calc-btn')?.addEventListener('click', () => this._calcularRota());


    // Geolocation button for origin
    document.getElementById('btn-locate-origin')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const originalText = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '⏳ Localizando...';
      

      if (!navigator.geolocation) {
        alert('Geolocalização não é suportada pelo seu navegador.');
        btn.disabled = false;
        btn.innerHTML = originalText;
        return;
      }
      

      navigator.geolocation.getCurrentPosition(
        async (position) => {
          const lat = position.coords.latitude;
          const lon = position.coords.longitude;
          try {
            const data = await Api.mapsReverse(lat, lon);
            if (data && data.formatted_address) {
              document.getElementById('km-origin').value = data.formatted_address;
              ExpensesPage._rememberKmPick('km-origin', data.formatted_address, lat, lon);
              toast('Posição localizada com sucesso!', 'success');
            } else {
              toast('Não foi possível obter o endereço para sua posição.', 'warning');
            }
          } catch (err) {
            console.error('Erro na engenharia reversa de mapas:', err);
            toast('Erro ao buscar endereço da sua posição.', 'error');
          } finally {
            btn.disabled = false;
            btn.innerHTML = originalText;
          }
        },
        (error) => {
          let msg = 'Erro ao obter localização.';
          if (error.code === error.PERMISSION_DENIED) msg = 'Acesso à localização negado pelo usuário.';
          else if (error.code === error.POSITION_UNAVAILABLE) msg = 'Localização indisponível.';
          else if (error.code === error.TIMEOUT) msg = 'Tempo esgotado ao obter localização.';
          toast(msg, 'error');
          btn.disabled = false;
          btn.innerHTML = originalText;
        },
        { enableHighAccuracy: true, timeout: 8000 }
      );
    });


    // Restore km calculation results if editing
    const sel = document.getElementById('ef-category');
    const opt = sel.options[sel.selectedIndex];
    const catName = (opt?.dataset.name || '').toLowerCase();
    const isKm = catName === 'quilometragem' || catName === 'km - viagem' || catName.includes('km') || catName.includes('quilometragem') || catName.includes('viagem');


    if (expense && isKm) {
      const targetUser = (expense.user_id && String(expense.user_id) !== String(App.user?.id) && this._editingExpenseUser)
        ? this._editingExpenseUser
        : App.user;
      const rateInfo = this.getMileageRateForUser(targetUser);
      let rate = rateInfo.rate;
      let rateName = rateInfo.name;

      if (expense.notes) {
        const levelMatch = expense.notes.match(/\/km\s*\(([^)]+)\)/i);
        if (levelMatch && levelMatch[1]) {
          rateName = levelMatch[1].trim();
        }
        const rateMatch = expense.notes.match(/Taxa\s*R\$\s*(\d+(?:[.,]\d+)?)/i);
        if (rateMatch) {
          const parsedSavedRate = this._parseRateNumber(rateMatch[1]);
          const activeRates = (this._mileageRates || []).filter(r => r.active !== false && r.active !== 0 && r.active !== 'false');
          const hasExactOne = activeRates.some(r => Math.abs(this._parseRateNumber(r.rate) - 1.0) < 0.001);
          if (parsedSavedRate > 0 && !(Math.abs(parsedSavedRate - 1.0) < 0.001 && !hasExactOne)) {
            rate = parsedSavedRate;
          } else if (levelMatch && levelMatch[1]) {
            const normSavedLvl = this.normalizeText(levelMatch[1]);
            const matchedLvlRate = activeRates.find(r => this.normalizeText(r.name) === normSavedLvl);
            if (matchedLvlRate) {
              const pLvl = this._parseRateNumber(matchedLvlRate.rate);
              if (pLvl > 0) rate = pLvl;
            }
          }
        }
      }


      const distMatch = (expense.description || '').match(/\((\d+(?:[.,]\d+)?)\s*km\)/i);
      const totalDist = distMatch ? (parseFloat(distMatch[1].replace(',', '.')) || 0) : 0;
      const baseDist = roundTripVal ? (totalDist / 2) : totalDist;


      // Detecção de pedágio salvo anteriormente
      let hasSavedToll = false;
      let tollUnitVal = 0;
      let savedPlazaValues = [];
      let savedTollPoints = [];
      const tollDescMatch = expense.description?.match(/Pedágio:\s*(?:R\$\s*)?([\d.,]+)/i);
      const tollNotesMatch = expense.notes?.match(/Pedágio:\s*(?:R\$\s*)?([\d.,]+)/i);
      const matchedTollStr = (tollDescMatch ? tollDescMatch[1] : (tollNotesMatch ? tollNotesMatch[1] : null));
      if (matchedTollStr) {
        hasSavedToll = true;
        const parsedT = parseFloat(matchedTollStr.replace(/[^\d.,]/g, '').replace(',', '.')) || 0;
        tollUnitVal = roundTripVal ? (parsedT / 2) : parsedT;
      } else if (expense.toll_amount && expense.toll_amount > 0) {
        hasSavedToll = true;
        tollUnitVal = roundTripVal ? (expense.toll_amount / 2) : expense.toll_amount;
      }

      const pointsNotesMatch = expense.notes?.match(/\[Praças:\s*(.*?)\]/i) || expense.description?.match(/\[Praças:\s*(.*?)\]/i);
      if (pointsNotesMatch && pointsNotesMatch[1]) {
        const rawItems = pointsNotesMatch[1].split(';').map(s => s.trim()).filter(Boolean);
        rawItems.forEach((item, idx) => {
          const itemMatch = item.match(/(?:\d+\.\s*)?(.*?):\s*R\$\s*([\d.,]+)/);
          if (itemMatch) {
            const pName = itemMatch[1].trim();
            const pVal = parseFloat(itemMatch[2].replace(/[^\d.,]/g, '').replace(',', '.')) || 0;
            savedPlazaValues.push({ name: pName, value: pVal });
            savedTollPoints.push(pName);
          } else {
            const pClean = item.replace(/^\d+\.\s*/, '').trim();
            savedPlazaValues.push({ name: pClean, value: 0 });
            savedTollPoints.push(pClean);
          }
        });
      } else if (Array.isArray(expense.toll_points)) {
        savedTollPoints = expense.toll_points;
        savedPlazaValues = expense.toll_points.map(name => ({ name, value: 0 }));
      }

      const tollCard = document.getElementById('km-toll-card');
      const tollInput = document.getElementById('km-toll-input');
      const listEl = document.getElementById('km-toll-points-list');
      const generalWrap = document.getElementById('km-toll-general-input-wrap');

      if (hasSavedToll && tollCard) {
        tollCard.style.display = 'block';
        if (savedPlazaValues.length > 0 && listEl) {
          listEl.innerHTML = `
            <div style="font-size:12px;font-weight:700;color:#92400e;margin-bottom:8px;display:flex;align-items:center;gap:5px;">
              <span>📍</span>
              <span>Praças identificadas na rota (${savedPlazaValues.length}):</span>
            </div>
            ${savedPlazaValues.map((p, idx) => `
              <div class="km-toll-plaza-row">
                <div class="km-toll-plaza-name">
                  <span class="km-toll-plaza-idx">${idx + 1}.</span> ${escHtml(p.name)}
                </div>
                <div class="km-toll-plaza-input-wrap">
                  <span class="km-toll-prefix">R$</span>
                  <input type="text" class="km-toll-item-input" data-index="${idx}" placeholder="0,00" value="${p.value > 0 ? p.value.toFixed(2).replace('.', ',') : ''}" />
                </div>
              </div>
            `).join('')}
          `;
          listEl.style.display = 'block';
          if (generalWrap) generalWrap.style.display = 'none';

          listEl.querySelectorAll('.km-toll-item-input').forEach(inp => {
            inp.addEventListener('input', () => this._updateKmTotals());
          });
        } else if (generalWrap && tollInput) {
          generalWrap.style.display = 'block';
          tollInput.value = tollUnitVal > 0 ? tollUnitVal.toFixed(2).replace('.', ',') : '';
        }
      }


      this._kmData = {
        distKm: baseDist.toFixed(2),
        calcDist: totalDist.toFixed(2),
        isRoundTrip: roundTripVal,
        rate: rate,
        rateName: rateName,
        hasTolls: hasSavedToll,
        tollPoints: savedTollPoints,
        plazaValues: savedPlazaValues,
        tollUnit: tollUnitVal,
        tollTotal: roundTripVal ? (tollUnitVal * 2) : tollUnitVal,
        kmSubtotal: totalDist * rate,
        total: expense.amount,
        origin: originVal,
        dest: destVal
      };


      this._updateKmTotals();
      document.getElementById('km-results').style.display = 'block';
    }


    // Listener para o checkbox de ida e volta (recalcula km e pedágio em tempo real)
    document.getElementById('km-roundtrip')?.addEventListener('change', () => {
      this._updateKmTotals();
    });


    // Listener para o input de pedágio (aceita vírgula ou ponto e recalcula instantaneamente)
    document.getElementById('km-toll-input')?.addEventListener('input', () => {
      this._updateKmTotals();
    });

    // Activate address autocomplete for origin and destination
    this._setupKmAddressAutocomplete('km-origin', 'km-origin-suggestions');
    this._setupKmAddressAutocomplete('km-dest', 'km-dest-suggestions');


    // Draft save
    if (!id) {
      document.getElementById('save-draft-btn')?.addEventListener('click', () => this._saveExpense(null, false));
    }
    document.getElementById('save-submit-btn').addEventListener('click', () => this._saveExpense(id, true));


    // Mascara de valor em ef-amount e validação em tempo real
    const amtInput = document.getElementById('ef-amount');
    if (amtInput) {
      amtInput.addEventListener('input', (e) => {
        let val = e.target.value.replace(/\D/g, '');
        if (val === '') { 
          e.target.value = ''; 
          this._checkAmountLimit();
          return; 
        }
        val = (parseInt(val, 10) / 100).toFixed(2);
        e.target.value = 'R$ ' + val.replace('.', ',');
        this._checkAmountLimit();
      });
    }


    // Receipt Attachment Controls (Photo / File / OCR with auto-compression)
    this._selectedReceiptFile = null;

    const stopCameraAndLoop = () => {
      if (window._autoCaptureInterval) {
        clearInterval(window._autoCaptureInterval);
        window._autoCaptureInterval = null;
      }
      if (window._activeCameraStream) {
        try {
          window._activeCameraStream.getTracks().forEach(t => t.stop());
        } catch (e) {}
        window._activeCameraStream = null;
      }
      window._stopAutoCaptureLoop = null;
    };
    window._stopAutoCaptureLoop = stopCameraAndLoop;

    const goToStep2 = () => {
      const step1 = document.getElementById('camera-step-wrap');
      const step2 = document.getElementById('expense-fields-step');
      const saveBtn = document.getElementById('save-submit-btn');
      if (step1) step1.style.display = 'none';
      if (step2) step2.style.display = 'block';
      if (saveBtn) saveBtn.style.display = 'inline-flex';
    };

    const goToStep1 = () => {
      if (!isAppEnvironment) {
        document.getElementById('ef-receipt-gallery')?.click();
        return;
      }
      const step1 = document.getElementById('camera-step-wrap');
      const step2 = document.getElementById('expense-fields-step');
      const saveBtn = document.getElementById('save-submit-btn');
      if (step2) step2.style.display = 'none';
      if (step1) step1.style.display = 'block';
      if (saveBtn) saveBtn.style.display = 'none';
      startCameraWithAutoCapture();
    };

    const processReceipt = async (file) => {
      if (!file) return;
      stopCameraAndLoop();

      const loader = document.getElementById('ocr-loading');
      if (loader) loader.style.display = 'block';

      try {
        const compressed = await this.compressImageIfNeeded(file);
        this._selectedReceiptFile = compressed;

        const pBox = document.getElementById('receipt-preview-box');
        const pThumb = document.getElementById('receipt-thumb');
        const pPdf = document.getElementById('receipt-pdf-icon');
        const pName = document.getElementById('receipt-filename');
        const pSize = document.getElementById('receipt-filesize');
        const pBadge = document.getElementById('receipt-status-badge');
        const uploadBtns = document.getElementById('receipt-upload-buttons');

        if (uploadBtns) uploadBtns.style.display = 'none';

        if (pBox && pName && pSize) {
          pName.textContent = compressed.name;
          const sizeKb = Math.round(compressed.size / 1024);
          pSize.textContent = `${sizeKb} KB (otimizado)`;

          if (compressed.type === 'application/pdf') {
            if (pThumb) pThumb.style.display = 'none';
            if (pPdf) pPdf.style.display = 'inline-block';
          } else {
            if (pPdf) pPdf.style.display = 'none';
            if (pThumb) {
              pThumb.src = URL.createObjectURL(compressed);
              pThumb.style.display = 'block';
            }
          }
          pBox.style.display = 'flex';
          if (pBadge) pBadge.style.display = 'inline-block';
        }

        // Processamento OCR inteligente via Azure AI Document Intelligence
        const formData = new FormData();
        formData.append('file', compressed);
        let data = null;
        try {
          const res = await fetch('/api/expenses/scan-receipt', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + Api.getToken() },
            body: formData
          });
          if (res.ok) {
            data = await res.json();
          } else {
            console.warn('scan-receipt retornou status não-ok, tentando fallback /ocr...');
            const fallbackRes = await fetch('/api/expenses/ocr', {
              method: 'POST',
              headers: { 'Authorization': 'Bearer ' + Api.getToken() },
              body: formData
            });
            if (fallbackRes.ok) {
              const fbData = await fallbackRes.json();
              data = {
                estabelecimento: fbData.provider,
                data: fbData.date,
                valorTotal: fbData.amount,
                category_suggestion: fbData.category_suggestion
              };
            }
          }
        } catch (fetchErr) {
          console.warn('Erro na requisição de leitura inteligente, tentando fallback local:', fetchErr);
          try {
            const fallbackRes = await fetch('/api/expenses/ocr', {
              method: 'POST',
              headers: { 'Authorization': 'Bearer ' + Api.getToken() },
              body: formData
            });
            if (fallbackRes.ok) {
              const fbData = await fallbackRes.json();
              data = {
                estabelecimento: fbData.provider,
                data: fbData.date,
                valorTotal: fbData.amount,
                category_suggestion: fbData.category_suggestion
              };
            }
          } catch (e) {}
        }

        if (data) {
          // Atualiza dados de auditoria
          this._currentAuditData = {
            alertas: data.alertas || [],
            has_alcohol: Boolean(data.has_alcohol),
            is_duplicate: Boolean(data.is_duplicate),
            cnpj: data.cnpj || '',
            chaveAcesso: data.chaveAcesso || '',
            hora: data.hora || ''
          };

          const alertBanner = document.getElementById('audit-alerts-banner');
          const alertList = document.getElementById('audit-alerts-list');
          if (alertBanner && alertList) {
            if (data.alertas && data.alertas.length > 0) {
              alertList.innerHTML = data.alertas.map(a => `<li>${escHtml(a)}</li>`).join('');
              alertBanner.style.display = 'block';
            } else {
              alertBanner.style.display = 'none';
              alertList.innerHTML = '';
            }
          }

          const providerVal = data.estabelecimento || data.provider;
          if (providerVal && providerVal !== 'Estabelecimento Comercial') {
            document.getElementById('ef-provider').value = providerVal;
          }
          const dateVal = data.data || data.date;
          if (dateVal) {
            document.getElementById('ef-date').value = dateVal;
          }
          const amountVal = data.valorTotal !== undefined ? data.valorTotal : data.amount;
          if (amountVal && amountVal > 0) {
            const strVal = Number(amountVal).toFixed(2).replace('.', ',');
            document.getElementById('ef-amount').value = 'R$ ' + strVal;
          }
          // Preenchimento automático da categoria de alimentação com base no horário de emissão
          const tTime = data.transaction_time || data.hora;
          let targetCategoryName = null;
          if (data.is_food_expense && tTime) {
            const timeMatch = String(tTime).match(/\b(\d{1,2}):(\d{2})\b/);
            if (timeMatch) {
              const h = parseInt(timeMatch[1], 10);
              const m = parseInt(timeMatch[2], 10);
              const totalMinutes = h * 60 + m;

              // Até 11:00 (00:00 até 11:00): Café da Manhã
              if (totalMinutes <= 11 * 60) {
                targetCategoryName = 'Café da Manhã';
              } else if (totalMinutes <= 17 * 60 + 59) { // De 11:01 até 17:59: Almoço
                targetCategoryName = 'Almoço';
              } else { // A partir das 18:00 (18:00 até 23:59): Jantar
                targetCategoryName = 'Jantar';
              }
            }
          }

          const sel = document.getElementById('ef-category') || document.getElementById('expense-category');
          if (sel) {
            let matched = false;
            if (targetCategoryName) {
              const cleanTarget = targetCategoryName.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
              for (let i = 0; i < sel.options.length; i++) {
                const optText = (sel.options[i].text || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                const optName = (sel.options[i].getAttribute('data-name') || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                if (optText.includes(cleanTarget) || optName.includes(cleanTarget)) {
                  sel.selectedIndex = i;
                  matched = true;
                  break;
                }
              }
              if (matched) {
                sel.dispatchEvent(new Event('change', { bubbles: true }));
              }
            } else if (data.category_suggestion) {
              for (let i = 0; i < sel.options.length; i++) {
                if (sel.options[i].text.toLowerCase().includes(data.category_suggestion.toLowerCase())) {
                  sel.selectedIndex = i;
                  matched = true;
                  break;
                }
              }
              if (matched) {
                sel.dispatchEvent(new Event('change', { bubbles: true }));
              }
            }
          }
          this._onCategoryChange();
          this._checkAmountLimit();

          if (typeof toast === 'function') {
            if (data.alertas && data.alertas.length > 0) {
              toast('Atenção: Alertas de auditoria identificados no comprovante (verifique o aviso)', 'warning');
            } else {
              let missingFields = [];
              if (!providerVal || providerVal === 'Estabelecimento Comercial') missingFields.push("estabelecimento");
              if (!dateVal) missingFields.push("data");
              if (!amountVal || amountVal <= 0) missingFields.push("valor total");

              if (missingFields.length > 0) {
                let missingStr = missingFields.join(", ");
                toast(`Comprovante lido: campo(s) ${missingStr} não identificado(s) automaticamente, favor verificar e preencher.`, 'warning');
              } else {
                toast('Comprovante lido com sucesso pelo Azure Document Intelligence!', 'success');
              }
            }
          }
        }
      } catch (err) {
        console.warn('Erro ao processar comprovante/OCR:', err);
      } finally {
        if (loader) loader.style.display = 'none';
      }
    };

    const startCameraWithAutoCapture = async () => {
      stopCameraAndLoop();
      if (!isAppEnvironment) {
        goToStep2();
        return;
      }
      window._stopAutoCaptureLoop = stopCameraAndLoop;

      const video = document.getElementById('camera-video-preview');
      const guideBox = document.getElementById('camera-guide-box');
      const statusPill = document.getElementById('camera-status-pill');
      const flashOverlay = document.getElementById('camera-flash-overlay');

      if (!video) return;

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        if (statusPill) statusPill.textContent = 'Câmera não suportada neste dispositivo';
        setTimeout(() => { stopCameraAndLoop(); goToStep2(); }, 1200);
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 2560 }
          }
        });

        // Se a pessoa já saiu do visor (galeria, manual ou fechou) enquanto a câmera abria, desliga
        const camStep = document.getElementById('camera-step-wrap');
        if (!video.isConnected || !camStep || camStep.style.display === 'none') {
          stream.getTracks().forEach(t => t.stop());
          return;
        }

        window._activeCameraStream = stream;
        video.srcObject = stream;
        try {
          await video.play();
        } catch (playErr) {
          console.warn('Erro no video.play():', playErr);
        }

        let steadyCounterMs = 0;
        const intervalMs = 250;
        let prevGrayscale = null;
        let isCapturing = false;

        const setGuideState = (state, text) => {
          if (guideBox) {
            guideBox.className = 'camera-guide-box ' + (
              state === 1 ? 'state-searching' :
              state === 2 ? 'state-detected' : 'state-capturing'
            );
          }
          if (statusPill) {
            statusPill.className = 'camera-status-pill ' + (
              state === 1 ? '' :
              state === 2 ? 'pill-detected' : 'pill-capturing'
            );
            statusPill.textContent = text;
          }
        };

        setGuideState(1, '🎯 Aponte para o cupom dentro da moldura');

        const triggerCapture = () => {
          if (isCapturing) return;
          isCapturing = true;
          setGuideState(3, '📸 Capturando...');

          if (flashOverlay) {
            flashOverlay.classList.add('flash-active');
            setTimeout(() => flashOverlay?.classList.remove('flash-active'), 250);
          }

          const capCanvas = document.createElement('canvas');
          capCanvas.width = video.videoWidth || 1920;
          capCanvas.height = video.videoHeight || 2560;
          const capCtx = capCanvas.getContext('2d');
          capCtx.drawImage(video, 0, 0, capCanvas.width, capCanvas.height);

          stopCameraAndLoop();

          capCanvas.toBlob((blob) => {
            if (blob) {
              const file = new File([blob], `comprovante_${Date.now()}.jpg`, { type: 'image/jpeg' });
              goToStep2();
              processReceipt(file);
            } else {
              goToStep2();
            }
          }, 'image/jpeg', 0.88);
        };

        const manualCaptureBtn = document.getElementById('btn-manual-capture');
        if (manualCaptureBtn) {
          manualCaptureBtn.onclick = () => {
            if (!isCapturing && video.videoWidth > 0) {
              triggerCapture();
            }
          };
        }

        const auxCanvas = document.createElement('canvas');
        auxCanvas.width = 160;
        auxCanvas.height = 240;
        const auxCtx = auxCanvas.getContext('2d', { willReadFrequently: true });

        window._autoCaptureInterval = setInterval(() => {
          if (isCapturing || !video || video.readyState < 2 || video.videoWidth === 0) return;

          auxCtx.drawImage(video, 0, 0, auxCanvas.width, auxCanvas.height);
          const roiX = 24;
          const roiY = 36;
          const roiW = 112;
          const roiH = 168;

          const imgData = auxCtx.getImageData(roiX, roiY, roiW, roiH);
          const data = imgData.data;
          const pixelCount = roiW * roiH;
          const currentGray = new Uint8Array(pixelCount);

          let sumLum = 0;
          let minLum = 255;
          let maxLum = 0;

          for (let i = 0, p = 0; i < data.length; i += 4, p++) {
            const lum = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
            currentGray[p] = lum;
            sumLum += lum;
            if (lum < minLum) minLum = lum;
            if (lum > maxLum) maxLum = lum;
          }

          const meanLum = sumLum / pixelCount;
          const contrast = maxLum - minLum;

          let sumGrad = 0;
          let gradSamples = 0;
          for (let y = 1; y < roiH - 1; y += 2) {
            const rowOffset = y * roiW;
            for (let x = 1; x < roiW - 1; x += 2) {
              const idx = rowOffset + x;
              const gx = Math.abs(currentGray[idx + 1] - currentGray[idx - 1]);
              const gy = Math.abs(currentGray[idx + roiW] - currentGray[idx - roiW]);
              sumGrad += (gx + gy);
              gradSamples++;
            }
          }
          const sharpness = gradSamples > 0 ? (sumGrad / gradSamples) : 0;

          let motionDiff = 0;
          if (prevGrayscale && prevGrayscale.length === pixelCount) {
            let diffSum = 0;
            for (let p = 0; p < pixelCount; p += 4) {
              diffSum += Math.abs(currentGray[p] - prevGrayscale[p]);
            }
            motionDiff = diffSum / (pixelCount / 4);
          }
          prevGrayscale = currentGray;

          const hasDocument = contrast >= 45 && meanLum >= 40 && meanLum <= 240;
          const isSharp = sharpness >= 8.5;
          const isStill = prevGrayscale && motionDiff <= 6.5;

          if (hasDocument && isSharp) {
            if (isStill) {
              steadyCounterMs += intervalMs;
              setGuideState(2, '⏳ Cupom detectado, mantenha o celular parado...');
              if (steadyCounterMs >= 1200) {
                triggerCapture();
              }
            } else {
              steadyCounterMs = 0;
              setGuideState(2, '⏳ Mantenha o celular firme...');
            }
          } else {
            steadyCounterMs = 0;
            setGuideState(1, '🎯 Aponte para o cupom dentro da moldura');
          }
        }, intervalMs);

      } catch (err) {
        console.warn('Erro ao acessar câmera:', err);
        if (statusPill) statusPill.textContent = '⚠️ Câmera indisponível. Carregue o arquivo ou preencha manualmente.';
        setTimeout(() => {
          stopCameraAndLoop();
          goToStep2();
        }, 1200);
      }
    };

    // Botão Escolher Arquivo / Galeria (no visor da câmera)
    const cameraGalleryBtn = document.getElementById('btn-camera-gallery');
    if (cameraGalleryBtn) {
      cameraGalleryBtn.addEventListener('click', () => {
        stopCameraAndLoop();
        // Vai para o formulário antes de abrir o seletor: se cancelar, não fica no visor preto
        goToStep2();
        document.getElementById('ef-receipt-gallery')?.click();
      });
    }

    // Link "Preencher manualmente sem foto"
    const skipPhotoBtn = document.getElementById('btn-skip-photo');
    if (skipPhotoBtn) {
      skipPhotoBtn.addEventListener('click', () => {
        stopCameraAndLoop();
        goToStep2();
      });
    }

    // Botão "Abrir Câmera" na Etapa 2
    const step2RetakeBtn = document.getElementById('btn-step2-retake');
    if (step2RetakeBtn) {
      step2RetakeBtn.addEventListener('click', () => {
        goToStep1();
      });
    }

    // Botão "Refazer Foto" na caixa do comprovante
    const retakePhotoBtn = document.getElementById('btn-retake-photo');
    if (retakePhotoBtn) {
      retakePhotoBtn.addEventListener('click', () => {
        this._selectedReceiptFile = null;
        this._currentAuditData = null;
        const pBox = document.getElementById('receipt-preview-box');
        const pBadge = document.getElementById('receipt-status-badge');
        const alertBanner = document.getElementById('audit-alerts-banner');
        const uploadBtns = document.getElementById('receipt-upload-buttons');
        if (pBox) pBox.style.display = 'none';
        if (pBadge) pBadge.style.display = 'none';
        if (alertBanner) alertBanner.style.display = 'none';
        if (uploadBtns) uploadBtns.style.display = 'flex';
        const galleryInput = document.getElementById('ef-receipt-gallery');
        if (galleryInput) galleryInput.value = '';
        if (isAppEnvironment) {
          goToStep1();
        } else {
          galleryInput?.click();
        }
      });
    }

    // Botão "Escolher Arquivo / Galeria" na Etapa 2
    const pickFileBtn = document.getElementById('btn-pick-file');
    if (pickFileBtn) {
      pickFileBtn.addEventListener('click', () => {
        stopCameraAndLoop();
        document.getElementById('ef-receipt-gallery')?.click();
      });
    }

    const galleryInput = document.getElementById('ef-receipt-gallery');
    if (galleryInput) {
      galleryInput.addEventListener('change', (e) => {
        if (e.target.files && e.target.files[0]) {
          goToStep2();
          processReceipt(e.target.files[0]);
        }
      });
    }

    // Botão Remover comprovante
    const removeReceiptBtn = document.getElementById('btn-remove-receipt');
    if (removeReceiptBtn) {
      removeReceiptBtn.addEventListener('click', () => {
        this._selectedReceiptFile = null;
        this._currentAuditData = null;
        const pBox = document.getElementById('receipt-preview-box');
        const pBadge = document.getElementById('receipt-status-badge');
        const alertBanner = document.getElementById('audit-alerts-banner');
        const uploadBtns = document.getElementById('receipt-upload-buttons');
        if (pBox) pBox.style.display = 'none';
        if (pBadge) pBadge.style.display = 'none';
        if (alertBanner) alertBanner.style.display = 'none';
        if (uploadBtns) uploadBtns.style.display = 'flex';
        if (galleryInput) galleryInput.value = '';
      });
    }

    // Se nova despesa normal e ambiente de App, inicia a câmera com auto-capture imediatamente
    if (isNewReceiptExpense && isAppEnvironment) {
      startCameraWithAutoCapture();
    }
  },

  async compressImageIfNeeded(file) {
    if (!file || file.type === 'application/pdf') return file;
    if (file.type && !file.type.startsWith('image/')) return file;

    return new Promise((resolve) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const maxDim = 1920;
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob((blob) => {
          if (blob) {
            const rawName = file.name || 'comprovante.jpg';
            const cleanName = rawName.replace(/\.[^/.]+$/, "") + ".jpg";
            const compressedFile = new File([blob], cleanName, { type: 'image/jpeg' });
            resolve(compressedFile);
          } else {
            resolve(file);
          }
        }, 'image/jpeg', 0.85);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(file);
      };
      img.src = url;
    });
  },


  _checkAmountLimit() {
    const sel = document.getElementById('ef-category');
    if (!sel) return { exceeded: false, limit: null, amount: 0 };
    const opt = sel.options[sel.selectedIndex];
    const catName = (opt?.dataset.name || '').toLowerCase();
    const isKm = catName === 'quilometragem' || catName === 'km - viagem' || catName.includes('km') || catName.includes('quilometragem') || catName.includes('viagem');
    
    const limitWarn = document.getElementById('limit-warning');
    const limitText = document.getElementById('limit-warning-text');
    const amtInput = document.getElementById('ef-amount');
    
    if (isKm) {
      return { exceeded: false, limit: null, amount: 0, isKm: true };
    }

    const limitStr = opt?.dataset.limit;
    const limit = (limitStr && !isNaN(parseFloat(limitStr)) && parseFloat(limitStr) > 0) ? parseFloat(limitStr) : null;
    const amtRaw = amtInput?.value || '';
    const amount = parseFloat(amtRaw.replace('R$ ', '').replace(/\./g, '').replace(',', '.')) || 0;

    if (!limit) {
      // Categoria sem limite de valor
      if (amtInput) {
        amtInput.style.borderColor = '';
        amtInput.style.backgroundColor = '';
      }
      const maxDays = opt?.dataset.maxdays;
      if (limitWarn && limitText) {
        if (maxDays) {
          limitText.textContent = `Máximo de ${maxDays} dias para esta categoria.`;
          limitWarn.style.background = 'var(--blue-bg)';
          limitWarn.style.borderColor = '#BFDBFE';
          limitWarn.style.color = 'var(--blue-text)';
          limitWarn.classList.remove('hidden');
        } else {
          limitWarn.classList.add('hidden');
        }
      }
      return { exceeded: false, limit: null, amount, isKm: false };
    }

    // Categoria com limite diário configurado
    if (amount > limit) {
      if (amtInput) {
        amtInput.style.borderColor = 'var(--red, #EF4444)';
        amtInput.style.backgroundColor = '#FEF2F2';
      }
      if (limitWarn && limitText) {
        limitText.innerHTML = `⚠️ <strong>Atenção:</strong> O valor digitado (<strong>${fmt(amount)}</strong>) <strong>excede o limite permitido de ${fmt(limit)}</strong> para esta categoria. Corrija o valor para conseguir salvar.`;
        limitWarn.style.background = '#FEF2F2';
        limitWarn.style.borderColor = '#FECACA';
        limitWarn.style.color = '#991B1B';
        limitWarn.classList.remove('hidden');
      }
      return { exceeded: true, limit, amount, isKm: false, catName: opt?.dataset.name || '' };
    } else {
      if (amtInput) {
        amtInput.style.borderColor = '';
        amtInput.style.backgroundColor = '';
      }
      if (limitWarn && limitText) {
        limitText.textContent = `Limite diário para esta categoria: ${fmt(limit)}`;
        limitWarn.style.background = 'var(--blue-bg)';
        limitWarn.style.borderColor = '#BFDBFE';
        limitWarn.style.color = 'var(--blue-text)';
        limitWarn.classList.remove('hidden');
      }
      return { exceeded: false, limit, amount, isKm: false, catName: opt?.dataset.name || '' };
    }
  },


  async _onCategoryChange() {
    const sel = document.getElementById('ef-category');
    const opt = sel.options[sel.selectedIndex];
    const nf      = opt?.dataset.nf === 'true';
    const catName = (opt?.dataset.name || '').toLowerCase();
    const isKm    = catName === 'quilometragem' || catName === 'km - viagem' || catName.includes('km') || catName.includes('quilometragem') || catName.includes('viagem');


    // Toggle KM block vs standard fields
    const kmBlock   = document.getElementById('km-block');
    const amtWrap   = document.getElementById('ef-amount-wrap');
    const descWrap  = document.getElementById('ef-desc-wrap');
    const notesWrap = document.getElementById('ef-notes-wrap');
    const receiptWrap = document.getElementById('ef-receipt-wrap');
    const providerWrap = document.getElementById('ef-provider-wrap');


    if (isKm) {
      kmBlock.style.display   = 'block';
      amtWrap.style.display   = 'none';
      descWrap.style.display  = 'none';
      if (notesWrap) notesWrap.style.display = 'none';
      if(receiptWrap) receiptWrap.style.display = 'none';
      if(providerWrap) providerWrap.style.display = 'none';
      // Make standard fields not required for km
      document.getElementById('ef-amount').removeAttribute('required');
      document.getElementById('ef-description').removeAttribute('required');
      document.getElementById('ef-provider')?.removeAttribute('required');
      document.getElementById('ef-receipt')?.removeAttribute('required');
    } else {
      kmBlock.style.display   = 'none';
      amtWrap.style.display   = '';
      descWrap.style.display  = '';
      if (notesWrap) notesWrap.style.display = '';
      if(receiptWrap) receiptWrap.style.display = '';
      if(providerWrap) providerWrap.style.display = '';
      
      // Restore standard required attributes
      document.getElementById('ef-amount').setAttribute('required', 'required');
      document.getElementById('ef-description').setAttribute('required', 'required');
      document.getElementById('ef-provider')?.setAttribute('required', 'required');
      if (nf) {
        document.getElementById('ef-receipt')?.setAttribute('required', 'required');
      } else {
        document.getElementById('ef-receipt')?.removeAttribute('required');
      }
      this._kmData = null;
    }


    document.getElementById('nf-warning').classList.toggle('hidden', !nf || isKm);


    const limitWarn = document.getElementById('limit-warning');
    const limitText = document.getElementById('limit-warning-text');
    if (isKm) {
      await this.ensureMileageRates();
      const targetUser = (this._editingExpenseUserId && String(this._editingExpenseUserId) !== String(App.user?.id) && this._editingExpenseUser)
        ? this._editingExpenseUser
        : App.user;
      const rateInfo = this.getMileageRateForUser(targetUser);
      const rate = rateInfo.rate;
      const formattedRate = rate.toFixed(2).replace('.', ',');

      limitText.textContent = `Taxa: R$ ${formattedRate}/km · calculado automaticamente pelo mapa (${rateInfo.name})`;
      limitWarn.style.background = 'var(--blue-bg)';
      limitWarn.style.borderColor = '#BFDBFE';
      limitWarn.style.color = 'var(--blue-text)';
      limitWarn.classList.remove('hidden');
    } else {
      this._checkAmountLimit();
    }
  },


  generateRouteImage(origin, dest, distance, tollText = null, plazaValues = [], isRoundTrip = false) {
    // Normalizar lista de praças
    const plazas = (Array.isArray(plazaValues) ? plazaValues : []).map(p => {
      if (typeof p === 'string') return { name: p, value: 0 };
      return { name: p.name || '', value: parseFloat(p.value) || 0 };
    }).filter(p => p.name.trim().length > 0);
    const hasPlazas = plazas.length > 0;

    let subtotalIda = 0;
    plazas.forEach(p => { subtotalIda += p.value; });
    const tollTotalCalc = isRoundTrip ? (subtotalIda * 2) : subtotalIda;

    // Altura dinâmica para acomodar todas as praças de pedágio sem cortes
    const boxHeight = hasPlazas ? (32 + (plazas.length * 22) + 12 + 28 + 12) : 0;
    const canvasHeight = Math.max(400, (hasPlazas ? (320 + boxHeight) : (tollText ? 360 : 300)) + 30);
    
    const canvas = document.createElement('canvas');
    canvas.width = 600;
    canvas.height = canvasHeight;
    const ctx = canvas.getContext('2d');
    

    const grad = ctx.createLinearGradient(0, 0, 600, canvasHeight);
    grad.addColorStop(0, '#4F46E5');
    grad.addColorStop(1, '#06B6D4');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 600, canvasHeight);
    

    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.fillRect(40, 25, 520, canvasHeight - 50);
    

    ctx.font = 'bold 22px sans-serif';
    ctx.fillStyle = '#1e1b4b';
    ctx.fillText('🚗 Comprovante de Km - Viagem', 60, 65);
    

    ctx.font = '13px sans-serif';
    ctx.fillStyle = '#64748b';
    ctx.fillText('Ponto Inicial:', 60, 100);
    

    ctx.font = 'bold 14px sans-serif';
    ctx.fillStyle = '#0f172a';
    const originWords = origin.split(', ');
    let originLine1 = originWords.slice(0, 3).join(', ');
    let originLine2 = originWords.slice(3).join(', ');
    ctx.fillText(originLine1, 60, 120);
    if (originLine2) ctx.fillText(originLine2, 60, 138);
    

    ctx.font = '13px sans-serif';
    ctx.fillStyle = '#64748b';
    ctx.fillText('Ponto Final:', 60, 175);
    

    ctx.font = 'bold 14px sans-serif';
    ctx.fillStyle = '#0f172a';
    const destWords = dest.split(', ');
    let destLine1 = destWords.slice(0, 3).join(', ');
    let destLine2 = destWords.slice(3).join(', ');
    ctx.fillText(destLine1, 60, 195);
    if (destLine2) ctx.fillText(destLine2, 60, 213);
    

    ctx.fillStyle = '#e0e7ff';
    ctx.fillRect(60, 240, 180, 38);
    ctx.fillStyle = '#4f46e5';
    ctx.font = 'bold 16px sans-serif';
    ctx.fillText(`${distance} km`, 80, 265);
    

    ctx.strokeStyle = '#10b981';
    ctx.lineWidth = 3;
    ctx.strokeRect(360, 240, 180, 38);
    ctx.font = 'bold 14px sans-serif';
    ctx.fillStyle = '#10b981';
    ctx.fillText('ROTA VERIFICADA', 385, 265);

    let curY = 295;
    if (hasPlazas) {
      ctx.fillStyle = '#fffbeb';
      ctx.fillRect(60, curY, 480, boxHeight);
      ctx.strokeStyle = '#fde68a';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(60, curY, 480, boxHeight);

      ctx.font = 'bold 13px sans-serif';
      ctx.fillStyle = '#92400e';
      ctx.fillText(`🛣️ Praças de Pedágio Identificadas na Rota (${plazas.length}):`, 72, curY + 22);

      let lineY = curY + 44;
      ctx.font = '12px sans-serif';
      for (let i = 0; i < plazas.length; i++) {
        const p = plazas[i];
        const valFormatted = p.value > 0 ? `R$ ${p.value.toFixed(2).replace('.', ',')}` : 'Isento / R$ 0,00';
        const fullText = `${i + 1}. ${p.name}`;
        const maxChars = 44;
        const displayName = fullText.length > maxChars ? (fullText.substring(0, maxChars - 3) + '...') : fullText;
        ctx.fillStyle = '#1e293b';
        ctx.fillText(displayName, 74, lineY);
        ctx.font = 'bold 12px sans-serif';
        ctx.fillStyle = '#b45309';
        ctx.fillText(valFormatted, 440, lineY);
        ctx.font = '12px sans-serif';
        lineY += 22;
      }

      // Linha divisória e resumo
      ctx.strokeStyle = '#fef3c7';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(72, lineY);
      ctx.lineTo(528, lineY);
      ctx.stroke();

      lineY += 18;
      ctx.font = 'bold 12px sans-serif';
      ctx.fillStyle = '#92400e';
      if (isRoundTrip) {
        ctx.fillText(`🔄 Subtotal ida: R$ ${subtotalIda.toFixed(2).replace('.', ',')}  × 2 (Ida e Volta)  =  Total: R$ ${tollTotalCalc.toFixed(2).replace('.', ',')}`, 74, lineY);
      } else {
        ctx.fillText(`Total pedágios: R$ ${tollTotalCalc.toFixed(2).replace('.', ',')}`, 74, lineY);
      }
    } else if (tollText) {
      ctx.fillStyle = '#fffbeb';
      ctx.fillRect(60, curY, 480, 36);
      ctx.strokeStyle = '#fde68a';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(60, curY, 480, 36);
      ctx.font = 'bold 12px sans-serif';
      ctx.fillStyle = '#92400e';
      ctx.fillText(`🛣️ ${tollText} (dispensado envio de comprovante físico)`, 72, curY + 23);
    }

    return new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  },

  _updateKmTotals() {
    if (!this._kmData) return;
    const isRound = !!document.getElementById('km-roundtrip')?.checked;
    const baseD = parseFloat(this._kmData.distKm) || 0;
    const r = this._kmData.rate || 0;
    const calcD = isRound ? (baseD * 2) : baseD;
    const kmSubtotal = calcD * r;

    let subtotalIda = 0;
    const plazaValues = [];
    if (this._kmData.hasTolls) {
      const itemInputs = document.querySelectorAll('.km-toll-item-input');
      if (itemInputs && itemInputs.length > 0) {
        itemInputs.forEach((inp, idx) => {
          const rawVal = (inp.value || '').replace('R$', '').trim();
          const cleanVal = rawVal.replace(/[^\d.,]/g, '').replace(',', '.');
          const pVal = parseFloat(cleanVal) || 0;
          const origName = (this._kmData.plazaValues && this._kmData.plazaValues[idx])
            ? this._kmData.plazaValues[idx].name
            : ((this._kmData.tollPoints && this._kmData.tollPoints[idx]) || `Praça ${idx + 1}`);
          plazaValues.push({ name: origName, value: pVal });
          subtotalIda += pVal;
        });
      } else {
        const tollInput = document.getElementById('km-toll-input');
        const rawToll = (tollInput?.value || '').replace('R$', '').trim();
        const cleanToll = rawToll.replace(/[^\d.,]/g, '').replace(',', '.');
        const pVal = parseFloat(cleanToll) || 0;
        subtotalIda = pVal;
        if (this._kmData.tollPoints && this._kmData.tollPoints.length > 0) {
          this._kmData.tollPoints.forEach(name => plazaValues.push({ name, value: 0 }));
        }
      }
    }

    const tollTotal = isRound ? (subtotalIda * 2) : subtotalIda;
    const total = kmSubtotal + tollTotal;

    this._kmData.isRoundTrip = isRound;
    this._kmData.calcDist = calcD.toFixed(2);
    this._kmData.kmSubtotal = kmSubtotal;
    this._kmData.tollUnit = subtotalIda;
    this._kmData.tollTotal = tollTotal;
    this._kmData.plazaValues = plazaValues;
    this._kmData.total = total;

    const distEl = document.getElementById('km-dist');
    const rateEl = document.getElementById('km-rate');
    const totalEl = document.getElementById('km-total');
    if (distEl) distEl.textContent = `${calcD.toFixed(2)} km`;
    if (rateEl) rateEl.textContent = `R$ ${r.toFixed(2).replace('.', ',')}`;
    if (totalEl) totalEl.textContent = fmt(total);

    const summaryText = document.getElementById('km-toll-summary-text');
    const totalBadge = document.getElementById('km-toll-total-badge');
    if (summaryText && totalBadge) {
      if (isRound) {
        summaryText.innerHTML = `Subtotal ida: <strong>R$ ${subtotalIda.toFixed(2).replace('.', ',')}</strong> · Ida e volta (2x): <strong>R$ ${tollTotal.toFixed(2).replace('.', ',')}</strong>`;
      } else {
        summaryText.innerHTML = `Subtotal ida: <strong>R$ ${subtotalIda.toFixed(2).replace('.', ',')}</strong>`;
      }
      totalBadge.textContent = `Total pedágios: R$ ${tollTotal.toFixed(2).replace('.', ',')}`;
    }

    const breakdownEl = document.getElementById('km-breakdown');
    if (breakdownEl) {
      if (this._kmData.hasTolls && tollTotal > 0) {
        breakdownEl.innerHTML = `
          <div style="font-size:12px;color:var(--text-3);padding:6px 10px;background:#f8fafc;border-radius:6px;border:1px solid #e2e8f0;text-align:center;">
            <span>Quilometragem (<strong>${fmt(kmSubtotal)}</strong>)</span> + 
            <span>Pedágio (<strong>${fmt(tollTotal)}</strong>)</span> = 
            <strong style="color:var(--ml-indigo);">${fmt(total)}</strong>
          </div>`;
        breakdownEl.style.display = 'block';
      } else {
        breakdownEl.style.display = 'none';
        breakdownEl.innerHTML = '';
      }
    }

    // Detecção de alteração de pedágio em relação ao favorito ativo
    const favBanner = document.getElementById('km-toll-fav-update-banner');
    const favNameEl = document.getElementById('km-toll-fav-name');
    if (favBanner && ExpensesPage._activeFavorite && ExpensesPage._activeFavorite.id && ExpensesPage._activeFavorite.originalFavoriteTolls) {
      if (ExpensesPage._favoriteChangeDismissed) {
        favBanner.style.display = 'none';
      } else {
        const origTolls = ExpensesPage._activeFavorite.originalFavoriteTolls || [];
        let hasDiff = false;
        if (plazaValues.length !== origTolls.length) {
          hasDiff = true;
        } else {
          for (let i = 0; i < plazaValues.length; i++) {
            const curCent = Math.round((plazaValues[i].value || 0) * 100);
            const origCent = Math.round((origTolls[i].value !== undefined ? origTolls[i].value : (origTolls[i].amount || 0)) * 100);
            if (curCent !== origCent) {
              hasDiff = true;
              break;
            }
          }
        }

        if (hasDiff) {
          if (favNameEl) {
            favNameEl.textContent = ExpensesPage._activeFavorite.label || ExpensesPage._activeFavorite.address.split(',')[0];
          }
          favBanner.style.display = 'block';

          // Bind banner buttons
          const updateBtn = document.getElementById('btn-update-fav-tolls');
          const dismissBtn = document.getElementById('btn-dismiss-fav-tolls');

          if (updateBtn) {
            updateBtn.onclick = async (e) => {
              e.preventDefault();
              updateBtn.disabled = true;
              updateBtn.textContent = 'Salvando...';
              try {
                const currentPlazaItems = (ExpensesPage._kmData?.plazaValues || []).map(p => ({
                  name: p.name,
                  amount: p.value
                }));
                const curTotal = ExpensesPage._kmData?.tollUnit || 0;
                await Api.updateFavoriteAddress(ExpensesPage._activeFavorite.id, {
                  toll_items: currentPlazaItems,
                  toll_total: curTotal
                });
                ExpensesPage._activeFavorite.toll_items = currentPlazaItems;
                ExpensesPage._activeFavorite.toll_total = curTotal;
                ExpensesPage._activeFavorite.originalFavoriteTolls = JSON.parse(JSON.stringify(ExpensesPage._kmData?.plazaValues || []));
                ExpensesPage._favoriteChangeDismissed = false;
                favBanner.style.display = 'none';
                if (typeof toast === 'function') toast('Valores de pedágio do favorito atualizados com sucesso!', 'success');
                await ExpensesPage.loadSavedAddresses();
              } catch(err) {
                console.warn('Erro ao atualizar pedágios do favorito:', err);
                if (typeof toast === 'function') toast(err.message || 'Erro ao atualizar favorito', 'error');
              } finally {
                updateBtn.disabled = false;
                updateBtn.textContent = 'Sim, atualizar favorito';
              }
            };
          }

          if (dismissBtn) {
            dismissBtn.onclick = (e) => {
              e.preventDefault();
              ExpensesPage._favoriteChangeDismissed = true;
              favBanner.style.display = 'none';
            };
          }
        } else {
          favBanner.style.display = 'none';
        }
      }
    } else if (favBanner) {
      favBanner.style.display = 'none';
    }
  },


  /* ── Mileage / Route Calculation ─────────────────────────────────────── */

  _savedAddresses: { favorites: [], recent: [] },

  async loadSavedAddresses() {
    try {
      const data = await Api.getSavedAddresses();
      if (data) {
        this._savedAddresses = {
          favorites: data.favorites || [],
          recent: data.recent || []
        };
      }
    } catch (err) {
      console.warn('Erro ao carregar endereços salvos:', err);
      this._savedAddresses = { favorites: [], recent: [] };
    }
  },

  _checkDestFavoritePrompt() {
    const promptEl = document.getElementById('km-dest-fav-prompt');
    if (!promptEl) return;

    const dest = document.getElementById('km-dest')?.value.trim();
    if (!dest) {
      promptEl.style.display = 'none';
      promptEl.innerHTML = '';
      return;
    }

    const normDest = dest.toLowerCase().replace(/\s+/g, ' ');
    const isFav = (this._savedAddresses?.favorites || []).some(
      f => f.address.toLowerCase().replace(/\s+/g, ' ') === normDest
    );

    if (isFav) {
      promptEl.style.display = 'none';
      promptEl.innerHTML = '';
      return;
    }

    promptEl.style.display = 'block';
    promptEl.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;width:100%;">
        <div style="font-size:12.5px;color:#92400e;display:flex;align-items:center;gap:6px;">
          <span style="font-size:14px;">⭐</span>
          <span>Deseja salvar este destino como favorito?</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <input type="text" id="km-fav-label-input" placeholder="Rótulo opcional (ex: Cliente A, Filial)" style="font-size:12px;padding:4px 8px;border-radius:6px;border:1px solid #fde68a;background:#fff;width:170px;" />
          <button type="button" class="btn btn-sm btn-primary" id="btn-save-as-fav" style="font-size:12px;padding:4px 10px;background:#d97706;border-color:#b45309;">
            ⭐ Salvar Favorito
          </button>
        </div>
      </div>
    `;

    const saveBtn = document.getElementById('btn-save-as-fav');
    if (saveBtn) {
      saveBtn.addEventListener('click', async (ev) => {
        ev.preventDefault();
        const label = document.getElementById('km-fav-label-input')?.value.trim() || null;

        // Coleta as praças e valores de pedágio atualmente visíveis (se já houver rota calculada)
        const plazaItems = [];
        let tollSum = 0;
        const itemInputs = document.querySelectorAll('.km-toll-item-input');
        if (itemInputs && itemInputs.length > 0) {
          itemInputs.forEach((inp, idx) => {
            const pVal = parseFloat((inp.value || '').replace(/[^\d.,]/g, '').replace(',', '.')) || 0;
            const pName = (ExpensesPage._kmData?.plazaValues && ExpensesPage._kmData.plazaValues[idx])
              ? ExpensesPage._kmData.plazaValues[idx].name
              : ((ExpensesPage._kmData?.tollPoints && ExpensesPage._kmData.tollPoints[idx]) || `Praça ${idx + 1}`);
            plazaItems.push({ name: pName, amount: pVal });
            tollSum += pVal;
          });
        } else {
          const rawToll = (document.getElementById('km-toll-input')?.value || '').replace(/[^\d.,]/g, '').replace(',', '.');
          const pVal = parseFloat(rawToll) || 0;
          if (pVal > 0) {
            plazaItems.push({ name: 'Pedágio', amount: pVal });
            tollSum = pVal;
          }
        }

        saveBtn.disabled = true;
        saveBtn.textContent = 'Salvando...';
        try {
          const resFav = await Api.saveFavoriteAddress({ address: dest, label, toll_items: plazaItems, toll_total: tollSum });
          await ExpensesPage.loadSavedAddresses();
          ExpensesPage._activeFavorite = {
            id: resFav.id,
            label: resFav.label || resFav.address.split(',')[0],
            address: resFav.address,
            toll_items: plazaItems,
            toll_total: tollSum,
            originalFavoriteTolls: JSON.parse(JSON.stringify(plazaItems))
          };
          ExpensesPage._favoriteChangeDismissed = false;

          promptEl.innerHTML = `
            <div style="font-size:12.5px;color:#15803d;font-weight:600;display:flex;align-items:center;gap:6px;width:100%;">
              <span>✅</span> Endereço e valores de pedágio salvos nos favoritos com sucesso!
            </div>
          `;
          if (typeof toast === 'function') toast('Endereço adicionado aos favoritos!', 'success');
          setTimeout(() => {
            promptEl.style.display = 'none';
            promptEl.innerHTML = '';
          }, 3500);
        } catch (err) {
          console.warn('Erro ao salvar favorito:', err);
          saveBtn.disabled = false;
          saveBtn.textContent = '⭐ Salvar Favorito';
          if (typeof toast === 'function') toast(err.message || 'Erro ao salvar favorito', 'error');
        }
      });
    }
  },

  // Coordenadas do local escolhido na lista (estabelecimento/endereço/GPS).
  // Enquanto o texto do campo não mudar, a rota usa esse ponto exato.
  _rememberKmPick(inputId, text, lat, lon) {
    if (!isFinite(lat) || !isFinite(lon)) return;
    this._kmPicks = this._kmPicks || {};
    this._kmPicks[inputId] = { text: (text || '').trim(), lat: Number(lat), lon: Number(lon) };
    this._kmLastRef = { lat: Number(lat), lon: Number(lon) };
  },

  _kmPickCoords(inputId) {
    const pick = this._kmPicks && this._kmPicks[inputId];
    const cur = document.getElementById(inputId)?.value.trim();
    if (pick && cur && pick.text === cur) return [pick.lat, pick.lon];
    return null;
  },

  // Ponto de referência para priorizar locais próximos na busca
  _kmNearRef(inputId) {
    const other = inputId === 'km-origin' ? 'km-dest' : 'km-origin';
    const otherCoords = this._kmPickCoords(other);
    if (otherCoords) return { lat: otherCoords[0], lon: otherCoords[1] };
    const own = this._kmPicks && this._kmPicks[inputId];
    if (own) return { lat: own.lat, lon: own.lon };
    return this._kmLastRef || null;
  },

  _setupKmAddressAutocomplete(inputId, dropdownId) {
    const input = document.getElementById(inputId);
    const dropdown = document.getElementById(dropdownId);
    if (!input || !dropdown) return;

    let timeoutId = null;

    const bindDropdownEvents = () => {
      const selectAddr = (e, addr, favId = null, coords = null) => {
        e.preventDefault();
        e.stopPropagation();
        input.value = addr;
        if (coords) {
          ExpensesPage._rememberKmPick(inputId, addr, coords.lat, coords.lon);
        } else if (ExpensesPage._kmPicks) {
          delete ExpensesPage._kmPicks[inputId];
        }
        dropdown.classList.add('hidden');
        dropdown.innerHTML = '';

        if (inputId === 'km-dest') {
          let favObj = null;
          if (favId) {
            favObj = (ExpensesPage._savedAddresses?.favorites || []).find(f => f.id === favId);
          } else {
            const normAddr = addr.toLowerCase().replace(/\s+/g, ' ');
            favObj = (ExpensesPage._savedAddresses?.favorites || []).find(
              f => f.address.toLowerCase().replace(/\s+/g, ' ') === normAddr
            );
          }

          if (favObj) {
            let parsedItems = [];
            try {
              if (typeof favObj.toll_items === 'string') {
                parsedItems = JSON.parse(favObj.toll_items || '[]');
              } else if (Array.isArray(favObj.toll_items)) {
                parsedItems = favObj.toll_items;
              }
            } catch(e) {
              parsedItems = [];
            }
            ExpensesPage._activeFavorite = {
              id: favObj.id,
              label: favObj.label || favObj.address.split(',')[0],
              address: favObj.address,
              toll_items: parsedItems,
              toll_total: favObj.toll_total || 0,
              originalFavoriteTolls: JSON.parse(JSON.stringify(parsedItems))
            };
            ExpensesPage._favoriteChangeDismissed = false;
          } else {
            ExpensesPage._activeFavorite = null;
            ExpensesPage._favoriteChangeDismissed = false;
          }
          ExpensesPage._checkDestFavoritePrompt();
        }

        const originVal = document.getElementById('km-origin')?.value.trim();
        const destVal = document.getElementById('km-dest')?.value.trim();
        if (originVal && destVal && originVal.toLowerCase() !== destVal.toLowerCase()) {
          ExpensesPage._calcularRota();
        }
      };

      dropdown.querySelectorAll('.autocomplete-item[data-address]').forEach(el => {
        const addr = el.dataset.address;
        const favId = el.dataset.favId ? parseInt(el.dataset.favId) : null;
        const lat = parseFloat(el.dataset.lat), lon = parseFloat(el.dataset.lon);
        const coords = (isFinite(lat) && isFinite(lon)) ? { lat, lon } : null;
        // Seleciona só no toque/clique "parado" (evento click). Arrastar o dedo
        // para rolar a lista no celular não dispara click, então não seleciona.
        // O mousedown só evita que o campo perca o foco no computador.
        el.addEventListener('mousedown', (e) => {
          if (e.target.closest('.fav-remove-btn')) return;
          e.preventDefault();
        });
        el.addEventListener('click', (e) => {
          if (e.target.closest('.fav-remove-btn')) return;
          selectAddr(e, addr, favId, coords);
        });
      });

      dropdown.querySelectorAll('.fav-remove-btn').forEach(btn => {
        const favId = parseInt(btn.dataset.favId);
        const onRemove = async (e) => {
          e.preventDefault();
          e.stopPropagation();
          try {
            await Api.removeFavoriteAddress(favId);
            await ExpensesPage.loadSavedAddresses();
            showSavedMenu();
            ExpensesPage._checkDestFavoritePrompt();
            if (typeof toast === 'function') toast('Endereço removido dos favoritos', 'info');
          } catch (err) {
            console.warn('Erro ao remover favorito:', err);
          }
        };
        btn.addEventListener('mousedown', (e) => e.preventDefault());
        btn.addEventListener('click', onRemove);
      });
    };

    const showSavedMenu = () => {
      if (inputId !== 'km-dest') return false;
      const favs = ExpensesPage._savedAddresses?.favorites || [];
      const recents = ExpensesPage._savedAddresses?.recent || [];

      if (favs.length === 0 && recents.length === 0) {
        dropdown.classList.add('hidden');
        dropdown.innerHTML = '';
        return false;
      }

      let html = '';

      if (favs.length > 0) {
        html += `<div class="autocomplete-section-header">⭐ Endereços Favoritos</div>`;
        favs.forEach(f => {
          const mainTitle = f.label
            ? `<span class="fav-label-badge">${escHtml(f.label)}</span>${escHtml(f.address.split(',')[0])}`
            : `⭐ ${escHtml(f.address.split(',')[0])}`;

          html += `
            <div class="autocomplete-item autocomplete-item-fav" data-address="${escHtml(f.address)}" data-fav-id="${f.id}">
              <div class="fav-main-content">
                <span class="autocomplete-item-title">${mainTitle}</span>
                <span class="autocomplete-item-sub">${escHtml(f.address)}</span>
              </div>
              <button type="button" class="fav-remove-btn" data-fav-id="${f.id}" title="Remover dos favoritos">✕</button>
            </div>
          `;
        });
      }

      if (recents.length > 0) {
        html += `<div class="autocomplete-section-header">🕒 Últimos Endereços (Recentes)</div>`;
        recents.forEach(r => {
          html += `
            <div class="autocomplete-item" data-address="${escHtml(r.address)}">
              <span class="autocomplete-item-title">🕒 ${escHtml(r.address.split(',')[0])}</span>
              <span class="autocomplete-item-sub">${escHtml(r.address)}</span>
            </div>
          `;
        });
      }

      dropdown.innerHTML = html;
      dropdown.classList.remove('hidden');
      bindDropdownEvents();
      return true;
    };

    if (inputId === 'km-dest') {
      input.addEventListener('focus', () => {
        if (input.value.trim().length < 3) {
          showSavedMenu();
        }
      });
      input.addEventListener('click', () => {
        if (input.value.trim().length < 3) {
          showSavedMenu();
        }
      });
    }

    input.addEventListener('input', (e) => {
      clearTimeout(timeoutId);
      const query = e.target.value.trim();

      if (inputId === 'km-dest') {
        const curDest = query.toLowerCase().replace(/\s+/g, ' ');
        if (ExpensesPage._activeFavorite && ExpensesPage._activeFavorite.address.toLowerCase().replace(/\s+/g, ' ') !== curDest) {
          ExpensesPage._activeFavorite = null;
          ExpensesPage._favoriteChangeDismissed = false;
          const banner = document.getElementById('km-toll-fav-update-banner');
          if (banner) banner.style.display = 'none';
        }
      }

      if (query.length < 3) {
        if (inputId === 'km-dest' && showSavedMenu()) {
          return;
        }
        dropdown.innerHTML = '';
        dropdown.classList.add('hidden');
        return;
      }

      timeoutId = setTimeout(async () => {
        try {
          let savedMatchesHtml = '';
          if (inputId === 'km-dest') {
            const qLower = query.toLowerCase();
            const matchedFavs = (ExpensesPage._savedAddresses?.favorites || []).filter(
              f => (f.label && f.label.toLowerCase().includes(qLower)) || f.address.toLowerCase().includes(qLower)
            );
            const matchedRecents = (ExpensesPage._savedAddresses?.recent || []).filter(
              r => r.address.toLowerCase().includes(qLower)
            );

            if (matchedFavs.length > 0) {
              savedMatchesHtml += `<div class="autocomplete-section-header">⭐ Favoritos Correspondentes</div>`;
              matchedFavs.forEach(f => {
                const mainTitle = f.label
                  ? `<span class="fav-label-badge">${escHtml(f.label)}</span>${escHtml(f.address.split(',')[0])}`
                  : `⭐ ${escHtml(f.address.split(',')[0])}`;
                savedMatchesHtml += `
                  <div class="autocomplete-item autocomplete-item-fav" data-address="${escHtml(f.address)}" data-fav-id="${f.id}">
                    <div class="fav-main-content">
                      <span class="autocomplete-item-title">${mainTitle}</span>
                      <span class="autocomplete-item-sub">${escHtml(f.address)}</span>
                    </div>
                    <button type="button" class="fav-remove-btn" data-fav-id="${f.id}" title="Remover dos favoritos">✕</button>
                  </div>
                `;
              });
            }

            if (matchedRecents.length > 0) {
              savedMatchesHtml += `<div class="autocomplete-section-header">🕒 Recentes Correspondentes</div>`;
              matchedRecents.forEach(r => {
                savedMatchesHtml += `
                  <div class="autocomplete-item" data-address="${escHtml(r.address)}">
                    <span class="autocomplete-item-title">🕒 ${escHtml(r.address.split(',')[0])}</span>
                    <span class="autocomplete-item-sub">${escHtml(r.address)}</span>
                  </div>
                `;
              });
            }
          }

          const searchData = await Api.mapsSearch(query, 7, ExpensesPage._kmNearRef(inputId));
          const items = searchData?.results || [];

          if ((!items || items.length === 0) && !savedMatchesHtml) {
            dropdown.innerHTML = `<div class="autocomplete-item" style="cursor:default;color:var(--text-4);"><span class="autocomplete-item-title">Nenhum endereço encontrado</span></div>`;
            dropdown.classList.remove('hidden');
            return;
          }

          let searchResultsHtml = '';
          if (items && items.length > 0) {
            if (savedMatchesHtml) {
              searchResultsHtml += `<div class="autocomplete-section-header">📍 Outros Resultados Encontrados</div>`;
            }
            searchResultsHtml += items.map(item => {
              const mainName = item.main_name || (item.formatted_address || '').split(',')[0];
              const subText = item.sub_text || item.formatted_address || '';
              const cleanAddress = item.formatted_address || mainName;
              const isPlace = item.kind === 'place';
              const coordAttrs = (isFinite(item.lat) && isFinite(item.lon))
                ? ` data-lat="${item.lat}" data-lon="${item.lon}"` : '';
              const catBadge = isPlace && item.category
                ? ` <span class="autocomplete-item-cat">${escHtml(item.category)}</span>` : '';

              return `
                <div class="autocomplete-item${isPlace ? ' autocomplete-item-place' : ''}" data-address="${escHtml(cleanAddress)}"${coordAttrs}>
                  <span class="autocomplete-item-title">${isPlace ? '🏢' : (item.kind === 'city' ? '🏙️' : '📍')} ${escHtml(mainName)}${catBadge}</span>
                  <span class="autocomplete-item-sub">${escHtml(subText)}</span>
                </div>`;
            }).join('');
          }

          dropdown.innerHTML = savedMatchesHtml + searchResultsHtml;
          dropdown.classList.remove('hidden');
          bindDropdownEvents();

        } catch (err) {
          console.warn('Erro na busca de endereços:', err);
        }
      }, 300);
    });

    document.addEventListener('click', (e) => {
      if (!input.contains(e.target) && !dropdown.contains(e.target)) {
        dropdown.classList.add('hidden');
      }
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        dropdown.classList.add('hidden');
      }
    });

    input.addEventListener('change', () => {
      const originVal = document.getElementById('km-origin')?.value.trim();
      const destVal = document.getElementById('km-dest')?.value.trim();
      if (originVal && destVal && originVal.toLowerCase() !== destVal.toLowerCase()) {
        ExpensesPage._calcularRota();
      }
    });

    input.addEventListener('blur', () => {
      setTimeout(() => {
        const originVal = document.getElementById('km-origin')?.value.trim();
        const destVal = document.getElementById('km-dest')?.value.trim();
        if (originVal && destVal && originVal.toLowerCase() !== destVal.toLowerCase() && !ExpensesPage._isCalculatingKmRoute) {
          if (!ExpensesPage._kmData || ExpensesPage._kmData.origin !== originVal || ExpensesPage._kmData.dest !== destVal) {
            ExpensesPage._calcularRota();
          }
        }
      }, 250);
    });
  },


  async _calcularRota() {
    const origin  = document.getElementById('km-origin')?.value.trim();
    const dest    = document.getElementById('km-dest')?.value.trim();
    const errEl   = document.getElementById('km-error');
    const loadingEl = document.getElementById('km-loading-indicator');
    const calcBtn = document.getElementById('km-calc-btn');
    if (errEl) errEl.textContent = '';

    if (!origin || !dest) {
      return;
    }
    if (origin.toLowerCase() === dest.toLowerCase()) {
      if (errEl) errEl.textContent = 'Ponto Inicial e Final não podem ser iguais.';
      return;
    }

    if (this._isCalculatingKmRoute) return;
    this._isCalculatingKmRoute = true;

    if (loadingEl) loadingEl.style.display = 'flex';
    if (calcBtn) {
      calcBtn.disabled    = true;
      calcBtn.textContent = '⏳ Calculando...';
    }


    try {
      // Cálculo de rota via Azure Maps (com fallback automático se não configurado)
      const routePayload = { origin, dest };
      const oCoords = this._kmPickCoords('km-origin');
      const dCoords = this._kmPickCoords('km-dest');
      if (oCoords) routePayload.origin_coords = oCoords;
      if (dCoords) routePayload.dest_coords = dCoords;
      const routeRes = await Api.mapsRoute(routePayload);
      if (!routeRes || !routeRes.distance_km) {
        errEl.textContent = 'Não foi possível calcular a rota para os endereços informados.';
        return;
      }

      const distKm = parseFloat(routeRes.distance_km);
      if (distKm < 1) { errEl.textContent = 'Distância mínima: 1 km.'; return; }

      const latA = routeRes.origin_coords[0], lonA = routeRes.origin_coords[1];
      const latB = routeRes.dest_coords[0], lonB = routeRes.dest_coords[1];
      const geojson = routeRes.geojson;


      if (distKm < 1) { errEl.textContent = 'Distância mínima: 1 km.'; return; }


      // Read rate from mileage_rates depending on user's job function
      await this.ensureMileageRates();
      const targetUser = (this._editingExpenseUserId && String(this._editingExpenseUserId) !== String(App.user?.id) && this._editingExpenseUser)
        ? this._editingExpenseUser
        : App.user;
      const rateInfo = this.getMileageRateForUser(targetUser);
      const rate = rateInfo.rate;


      const isRoundTrip = document.getElementById('km-roundtrip')?.checked;
      const calcDist = isRoundTrip ? (distKm * 2) : distKm;
      const total = calcDist * rate;


      // Detecção de pedágios na rota (praças pela base OSM/Azure; valor estimado pelo Google
      // Routes API e último valor usado em cada praça, quando disponíveis)
      const tollEstimate = routeRes.toll_estimate || null;
      const googleAmount = (tollEstimate && parseFloat(tollEstimate.amount) > 0) ? parseFloat(tollEstimate.amount) : null;
      const googlePlazaVals = (tollEstimate && Array.isArray(tollEstimate.plaza_values)) ? tollEstimate.plaza_values : [];
      const tollMemory = (routeRes.toll_memory && typeof routeRes.toll_memory === 'object') ? routeRes.toll_memory : {};
      const hasTolls = Boolean(routeRes.has_tolls) || googleAmount !== null;
      const apiTollAmount = googleAmount !== null
        ? googleAmount
        : ((routeRes.toll_amount !== null && routeRes.toll_amount !== undefined) ? parseFloat(routeRes.toll_amount) : null);
      const fmtBRL = (v) => `R$ ${Number(v || 0).toFixed(2).replace('.', ',')}`;
      const tollSectionsCount = routeRes.toll_sections_count || 0;
      const tollPoints = Array.isArray(routeRes.toll_points) ? routeRes.toll_points : [];

      const tollCard = document.getElementById('km-toll-card');
      const tollInput = document.getElementById('km-toll-input');
      const tollNotice = document.getElementById('km-toll-notice');
      const tollBadge = document.getElementById('km-toll-badge');
      const tollListEl = document.getElementById('km-toll-points-list');
      const generalWrap = document.getElementById('km-toll-general-input-wrap');

      let initialTollUnit = 0;
      let plazaValues = [];
      if (hasTolls) {
        if (tollCard) tollCard.style.display = 'block';
        if (tollBadge) {
          const count = tollPoints.length || tollSectionsCount;
          tollBadge.textContent = count > 0 ? `${count} pedágio(s) detectado(s)` : 'Pedágio na rota';
        }
        if (tollNotice) {
          tollNotice.textContent = tollPoints.length > 0
            ? 'Identificamos as praças de pedágio no trajeto. Confira o valor de ida de cada praça (comprovante dispensado; caso isenta, deixe R$ 0,00).'
            : 'Há pedágio no trajeto. Confira o valor total de ida (comprovante dispensado; caso isento, deixe R$ 0,00).';
        }

        if (tollListEl) {
          if (tollPoints.length > 0) {
            const favTolls = ExpensesPage._activeFavorite?.toll_items || [];
            plazaValues = tollPoints.map((name, idx) => {
              let matchedVal = 0;
              if (favTolls.length > 0) {
                const normName = name.toLowerCase();
                const byName = favTolls.find(t => {
                  if (!t.name) return false;
                  const tNorm = t.name.toLowerCase();
                  return tNorm === normName || normName.includes(tNorm) || tNorm.includes(normName);
                });
                if (byName) {
                  matchedVal = parseFloat(byName.amount !== undefined ? byName.amount : byName.value) || 0;
                } else if (favTolls[idx]) {
                  matchedVal = parseFloat(favTolls[idx].amount !== undefined ? favTolls[idx].amount : favTolls[idx].value) || 0;
                }
              }
              if (matchedVal > 0) return { name, value: matchedVal, source: 'fav' };
              const memVal = parseFloat(tollMemory[name]) || 0;
              if (memVal > 0) return { name, value: memVal, source: 'mem' };
              const gVal = parseFloat(googlePlazaVals[idx]) || 0;
              if (gVal > 0) {
                const tagVals = (tollEstimate && Array.isArray(tollEstimate.plaza_values_tag)) ? tollEstimate.plaza_values_tag : [];
                const isTag = (parseFloat(tagVals[idx]) || 0) > 0;
                return { name, value: gVal, source: isTag ? 'google_tag' : 'google_plaza' };
              }
              return { name, value: 0, source: '' };
            });

            // Google dá o total da ida: o que falta para fechar esse total vai para as praças sem valor
            const unknownIdx = plazaValues.map((p, i) => (p.value > 0 ? -1 : i)).filter(i => i >= 0);
            if (googleAmount !== null && unknownIdx.length > 0) {
              const knownSum = plazaValues.reduce((acc, p) => acc + (p.value || 0), 0);
              const remCents = Math.round((googleAmount - knownSum) * 100);
              if (remCents > 0) {
                const each = Math.floor(remCents / unknownIdx.length);
                unknownIdx.forEach((i, k) => {
                  const cents = each + (k === unknownIdx.length - 1 ? remCents - each * unknownIdx.length : 0);
                  plazaValues[i].value = cents / 100;
                  plazaValues[i].source = 'google';
                });
              }
            }

            // Guarda snapshot dos valores originais carregados do favorito para detecção de alterações
            if (ExpensesPage._activeFavorite) {
              ExpensesPage._activeFavorite.originalFavoriteTolls = JSON.parse(JSON.stringify(plazaValues));
              ExpensesPage._favoriteChangeDismissed = false;
            }

            const hasRestoredFav = plazaValues.some(p => p.source === 'fav');
            const hasAuto = plazaValues.some(p => p.source && p.source !== 'fav');
            const srcLabel = { fav: 'favorito', mem: 'último valor usado', google: 'estimativa Google, rateio do total', google_plaza: 'Google, tarifa cabine', google_tag: 'Google, tarifa com tag' };
            const plazaSum = plazaValues.reduce((acc, p) => acc + (p.value || 0), 0);
            const googleHint = googleAmount !== null
              ? `<div style="font-size:11px;color:#78350f;margin-top:6px;">Total da rota no Google (tarifa de cabine): <strong>${fmtBRL(googleAmount)}</strong>${Math.abs(plazaSum - googleAmount) >= 0.05 ? ` · soma das praças: ${fmtBRL(plazaSum)}` : ''}. Confira e ajuste se o valor pago foi diferente.</div>`
              : '';

            tollListEl.innerHTML = `
              <div style="font-size:12px;font-weight:700;color:#92400e;margin-bottom:8px;display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
                <span>📍</span>
                <span>Praças identificadas na rota (${tollPoints.length}):</span>
                ${hasRestoredFav ? `<span style="font-size:11px;font-weight:700;color:#15803d;background:#dcfce7;border:1px solid #86efac;padding:1px 7px;border-radius:12px;margin-left:auto;">Valores restaurados do favorito ⭐</span>` : ''}
                ${hasAuto && !hasRestoredFav ? `<span style="font-size:11px;font-weight:700;color:#1d4ed8;background:#dbeafe;border:1px solid #93c5fd;padding:1px 7px;border-radius:12px;margin-left:auto;">Valores preenchidos automaticamente</span>` : ''}
              </div>
              ${plazaValues.map((p, idx) => `
                <div class="km-toll-plaza-row">
                  <div class="km-toll-plaza-name">
                    <span class="km-toll-plaza-idx">${idx + 1}.</span> ${escHtml(p.name)}
                    ${p.source && p.value > 0 ? `<span style="font-size:10px;font-weight:600;color:#64748b;margin-left:4px;">(${srcLabel[p.source] || ''})</span>` : ''}
                  </div>
                  <div class="km-toll-plaza-input-wrap">
                    <span class="km-toll-prefix">R$</span>
                    <input type="text" class="km-toll-item-input" data-index="${idx}" placeholder="0,00" value="${p.value > 0 ? p.value.toFixed(2).replace('.', ',') : ''}" />
                  </div>
                </div>
              `).join('')}
              ${googleHint}
            `;
            tollListEl.style.display = 'block';
            if (generalWrap) generalWrap.style.display = 'none';

            tollListEl.querySelectorAll('.km-toll-item-input').forEach(inp => {
              inp.addEventListener('input', () => this._updateKmTotals());
            });
          } else {
            tollListEl.style.display = 'none';
            tollListEl.innerHTML = '';
            if (generalWrap) generalWrap.style.display = 'block';
          }
        }

        if (plazaValues.length > 0) {
          initialTollUnit = plazaValues.reduce((acc, p) => acc + (p.value || 0), 0);
        } else if (ExpensesPage._activeFavorite?.toll_total > 0) {
          initialTollUnit = ExpensesPage._activeFavorite.toll_total;
          if (tollInput) tollInput.value = initialTollUnit.toFixed(2).replace('.', ',');
        } else if (apiTollAmount && apiTollAmount > 0) {
          initialTollUnit = apiTollAmount;
          if (tollInput) tollInput.value = apiTollAmount.toFixed(2).replace('.', ',');
          if (tollNotice && googleAmount !== null) {
            tollNotice.textContent = `Há pedágio no trajeto. Valor de ida preenchido pela estimativa do Google (${fmtBRL(googleAmount)}); confira e ajuste se o valor pago foi diferente (comprovante dispensado).`;
          }
        } else {
          initialTollUnit = 0;
          if (tollInput) tollInput.value = '';
        }
      } else {
        if (tollCard) tollCard.style.display = 'none';
        if (tollInput) tollInput.value = '';
        if (tollListEl) {
          tollListEl.style.display = 'none';
          tollListEl.innerHTML = '';
        }
        if (generalWrap) generalWrap.style.display = 'none';
        const favBanner = document.getElementById('km-toll-fav-update-banner');
        if (favBanner) favBanner.style.display = 'none';
      }

      this._kmData = { 
        distKm: distKm.toFixed(2), 
        calcDist: calcDist.toFixed(2), 
        isRoundTrip, 
        rate, 
        rateName: rateInfo.name,
        hasTolls,
        tollPoints,
        plazaValues,
        tollUnit: initialTollUnit,
        tollTotal: isRoundTrip ? (initialTollUnit * 2) : initialTollUnit,
        kmSubtotal: total,
        total, 
        origin, 
        dest 
      };


      // Update result chips & tolls
      document.getElementById('km-results').style.display = 'block';
      this._updateKmTotals();


      // Render / update Leaflet map
      const mapEl = document.getElementById('km-map');
      mapEl.style.display = 'block';


      if (this._kmMap) {
        this._kmMap.remove();
        this._kmMap = null;
      }


      // Small delay so the DOM becomes visible before Leaflet measures
      await new Promise(r => setTimeout(r, 80));


      const lmap = L.map('km-map');
      this._kmMap = lmap;


      L.tileLayer('/api/maps/tile/{z}/{x}/{y}', {
        attribution: '© Microsoft Azure Maps',
        maxZoom: 18,
      }).addTo(lmap);


      // Draw GeoJSON route polyline
      const poly = L.geoJSON(geojson, {
        style: { color: '#4F46E5', weight: 4, opacity: 0.85 },
      }).addTo(lmap);


      // Custom markers
      const pinIcon = (label, color) => L.divIcon({
        html: `<div style="background:${color};color:white;font-weight:700;font-size:11px;
                             padding:4px 8px;border-radius:20px;white-space:nowrap;
                             box-shadow:0 2px 8px rgba(0,0,0,.25);">${label}</div>`,
        className: '',
        iconAnchor: [0, 12],
      });


      L.marker([latA, lonA], { icon: pinIcon('Início', '#10B981') }).addTo(lmap)
        .bindPopup(`<b>Início</b><br>${escHtml(origin)}`);
      L.marker([latB, lonB], { icon: pinIcon('Fim', '#EF4444') }).addTo(lmap)
        .bindPopup(`<b>Fim</b><br>${escHtml(dest)}`);


      lmap.fitBounds(poly.getBounds(), { padding: [24, 24] });


      toast(`Rota calculada: ${distKm.toFixed(1)} km • ${fmt(total)}`, 'success');
      this._checkDestFavoritePrompt();
    } catch (err) {
      if (errEl) errEl.textContent = 'Erro ao calcular rota: ' + err.message;
    } finally {
      this._isCalculatingKmRoute = false;
      if (loadingEl) loadingEl.style.display = 'none';
      if (calcBtn) {
        calcBtn.disabled    = false;
        calcBtn.textContent = '🗺️ Calcular Rota (Azure Maps)';
      }
    }
  },


  async _saveExpense(id, submit) {
    const errEl = document.getElementById('ef-error');
    errEl.classList.add('hidden');


    const sel     = document.getElementById('ef-category');
    const opt     = sel.options[sel.selectedIndex];
    const catName = (opt?.dataset.name || '').toLowerCase();
    const isKm    = catName === 'quilometragem' || catName === 'km - viagem' || catName.includes('km') || catName.includes('quilometragem') || catName.includes('viagem');


    const catId = parseInt(document.getElementById('ef-category').value);
    const ccId  = parseInt(document.getElementById('ef-cc').value);
    const date  = document.getElementById('ef-date').value;


    let amount, description, notes, provider;


    if (isKm) {
      // Quilometragem: values come from route calculation
      if (!this._kmData) {
        errEl.textContent = 'Calcule a rota antes de salvar.';
        errEl.classList.remove('hidden');
        return;
      }
      const kmNotes = document.getElementById('km-notes')?.value.trim();
      if (!kmNotes) {
        errEl.textContent = 'Preencha a observação da despesa.';
        errEl.classList.remove('hidden');
        document.getElementById('km-notes')?.focus();
        return;
      }
      amount      = parseFloat(this._kmData.total.toFixed(2));
      const roundTripText = this._kmData.isRoundTrip ? " (Ida e Volta)" : "";
      const hasTollValue = Boolean(this._kmData.hasTolls && this._kmData.tollTotal > 0);
      const plazaValues = this._kmData.plazaValues || [];
      const hasPlazas = plazaValues.length > 0;
      const plazasBadge = hasPlazas ? ` (${plazaValues.length} praça${plazaValues.length > 1 ? 's' : ''})` : "";
      const tollText = hasTollValue
        ? ` | Pedágio: R$ ${this._kmData.tollTotal.toFixed(2).replace('.', ',')}${plazasBadge}`
        : "";
      description = `Quilometragem: ${this._kmData.origin} → ${this._kmData.dest} (${this._kmData.calcDist} km)${roundTripText}${tollText}`;
      const rateLabel = this._kmData.rateName ? ` (${this._kmData.rateName})` : '';
      const tollNotes = hasTollValue
        ? ` · KM: ${fmt(this._kmData.kmSubtotal)} + Pedágio: ${fmt(this._kmData.tollTotal)} = Total: ${fmt(this._kmData.total)}`
        : ` · Total ${this._kmData.calcDist} km`;
      const tollPointsStr = hasPlazas
        ? ` · [Praças: ${plazaValues.map((p, idx) => `${idx + 1}. ${p.name}: R$ ${p.value.toFixed(2).replace('.', ',')}`).join('; ')}]`
        : '';
      notes       = `${kmNotes} · Taxa R$ ${this._kmData.rate.toFixed(2).replace('.', ',')}/km${rateLabel}${tollNotes}${tollPointsStr}`;
    } else {
      let amtStr  = document.getElementById('ef-amount').value || '';
      amount      = parseFloat(amtStr.replace('R$ ', '').replace(/\\./g, '').replace(',', '.'));
      description = document.getElementById('ef-description').value.trim();
      notes       = document.getElementById('ef-notes') ? document.getElementById('ef-notes').value.trim() : '';
      provider    = document.getElementById('ef-provider')?.value.trim();
    }


    // Validate common fields
    if (!catId || !ccId || !date) {
      errEl.textContent = 'Preencha todos os campos obrigatórios.';
      errEl.classList.remove('hidden');
      return;
    }
    if (!isKm && (!amount || !description)) {
      errEl.textContent = 'Preencha todos os campos obrigatórios.';
      errEl.classList.remove('hidden');
      return;
    }
    if (!isKm && amount <= 0) {
      errEl.textContent = 'O valor deve ser maior que zero.';
      errEl.classList.remove('hidden');
      return;
    }


    // Business rule: check daily limit (skip for km — limit stores rate, not ceiling; skip if no limit)
    if (!isKm) {
      const limitStr = opt?.dataset.limit;
      const limit = (limitStr && !isNaN(parseFloat(limitStr)) && parseFloat(limitStr) > 0) ? parseFloat(limitStr) : null;
      if (limit && amount > limit) {
        errEl.textContent = `O valor de ${fmt(amount)} excede o limite máximo permitido de ${fmt(limit)} para a categoria "${opt?.dataset.name || 'selecionada'}". Corrija o valor para continuar.`;
        errEl.classList.remove('hidden');
        this._checkAmountLimit();
        document.getElementById('ef-amount')?.focus();
        if (typeof toast === 'function') {
          toast(`Valor excede o limite permitido de ${fmt(limit)}. Ajuste o valor antes de salvar.`, 'error');
        }
        return; // BLOQUEIA O SALVAMENTO!
      }
    }


    const body = { 
      category_id: catId, 
      cost_center_id: ccId, 
      expense_date: date, 
      amount, 
      description, 
      notes: notes || null, 
      provider: provider || null 
    };

    if (isKm && this._kmData?.hasTolls && this._kmData?.tollTotal > 0) {
      body.toll_amount = parseFloat(this._kmData.tollTotal.toFixed(2));
    }

    if (this._currentAuditData) {
      if (this._currentAuditData.cnpj) body.receipt_cnpj = this._currentAuditData.cnpj;
      if (this._currentAuditData.chaveAcesso) body.receipt_access_key = this._currentAuditData.chaveAcesso;
      if (this._currentAuditData.hora) body.receipt_time = this._currentAuditData.hora;
      body.has_alcohol = Boolean(this._currentAuditData.has_alcohol);
      body.is_duplicate = Boolean(this._currentAuditData.is_duplicate);
      if (this._currentAuditData.alertas && this._currentAuditData.alertas.length > 0) {
        body.audit_alerts = JSON.stringify(this._currentAuditData.alertas);
      }
    }

    if (isKm && submit && this._kmData) {
      const originCity = this.extractCity(this._kmData.origin);
      if (originCity && this._kmData.dest) {
        const saveBtnPre = document.getElementById('save-submit-btn');
        const prevBtnText = saveBtnPre.textContent;
        saveBtnPre.disabled = true;
        saveBtnPre.textContent = 'Verificando...';
        let existingList = [];
        const targetUid = this._editingExpenseUserId || App.user?.id;
        try {
          const isOtherUser = targetUid && App.user?.id && String(targetUid) !== String(App.user.id);
          const params = isOtherUser
            ? { scope: 'team', user_id: targetUid, date_from: date, date_to: date, limit: 100 }
            : { scope: 'personal', date_from: date, date_to: date, limit: 100 };
          const resExps = await Api.getExpenses(params);
          existingList = (resExps && Array.isArray(resExps.items)) ? resExps.items : (this.loadedExpenses || []);
        } catch (chkErr) {
          existingList = this.loadedExpenses || [];
        } finally {
          saveBtnPre.disabled = false;
          saveBtnPre.textContent = prevBtnText;
        }

        const dupKm = existingList.find(ex => {
          if (!ex) return false;
          if (id && String(ex.id) === String(id)) return false;
          if (ex.status === 'rejeitado' || ex.status === 'cancelada') return false;
          if (targetUid && ex.user_id && String(ex.user_id) !== String(targetUid)) return false;
          if (String(ex.expense_date || '').slice(0, 10) !== String(date).slice(0, 10)) return false;
          const exCatLower = (ex.category_name || '').toLowerCase();
          const exDescLower = (ex.description || '').toLowerCase();
          const exIsKm = exCatLower.includes('quilometragem') || exCatLower.includes('km') || exDescLower.startsWith('quilometragem:');
          if (!exIsKm) return false;
          const { origin: exOrig, dest: exDest } = this.extractKmRoute(ex.description);
          return this.extractCity(exOrig) === originCity && this.isSameKmDestination(this._kmData.dest, exDest);
        });

        if (dupKm) {
          const dispCity = this.extractDisplayCity(this._kmData.origin) || originCity;
          const dispDest = this.extractDisplayCity(this._kmData.dest) || this._kmData.dest;
          const confirmDupMsg = `⚠️ Possível despesa duplicada: já existe um lançamento de Quilometragem nesta data partindo de ${dispCity} para ${dispDest}. Deseja salvar mesmo assim?`;
          if (!window.confirm(confirmDupMsg)) {
            return;
          }
        }
      }
    }


    const saveBtn = document.getElementById('save-submit-btn');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Salvando...';


    try {
      let expense;
      if (id) {
        expense = await Api.updateExpense(id, body);
        if (isKm) {
          try {
            const tollVoucherText = (this._kmData.hasTolls && this._kmData.tollTotal > 0)
              ? `Pedágio: R$ ${this._kmData.tollTotal.toFixed(2).replace('.', ',')}`
              : null;
            const blob = await this.generateRouteImage(
              this._kmData.origin,
              this._kmData.dest,
              this._kmData.calcDist,
              tollVoucherText,
              this._kmData.plazaValues || [],
              this._kmData.isRoundTrip
            );
            if (blob) {
              const fileName = `mapa_viagem_${expense.id}.png`;
              expense.receipt_path = fileName;
              _saveDb();
              const formData = new FormData();
              formData.append('file', blob, fileName);
              await fetch(`/api/expenses/${expense.id}/upload`, {
                method: 'POST',
                headers: { 'Authorization': 'Bearer ' + Api.getToken() },
                body: formData
              });
            }
          } catch(e) {
            console.warn('Erro ao atualizar comprovante de rota:', e);
          }
        } else if (this._selectedReceiptFile) {
          const receiptFile = this._selectedReceiptFile;
          expense.receipt_path = receiptFile.name;
          _saveDb();
          const formData = new FormData();
          formData.append('file', receiptFile);
          try {
            await fetch(`/api/expenses/${expense.id}/upload`, {
              method: 'POST',
              headers: { 'Authorization': 'Bearer ' + Api.getToken() },
              body: formData
            });
          } catch(e) {
            console.warn('Erro ao atualizar anexo:', e);
          }
        }
        if (expense && (expense.reverted_to_approval || expense.status === 'aguardando_aprovacao')) {
          toast('Despesa atualizada! Como estava aprovada, voltou para aprovação.', 'success');
        } else {
          toast('Despesa atualizada!', 'success');
        }
      } else {
        expense = await Api.createExpense(body);

        if (isKm) {
          try {
            const tollVoucherText = (this._kmData.hasTolls && this._kmData.tollTotal > 0)
              ? `Pedágio: R$ ${this._kmData.tollTotal.toFixed(2).replace('.', ',')}`
              : null;
            const blob = await this.generateRouteImage(
              this._kmData.origin,
              this._kmData.dest,
              this._kmData.calcDist,
              tollVoucherText,
              this._kmData.plazaValues || [],
              this._kmData.isRoundTrip
            );
            if (blob) {
              const fileName = `mapa_viagem_${expense.id}.png`;
              expense.receipt_path = fileName;
              _saveDb();
              const formData = new FormData();
              formData.append('file', blob, fileName);
              await fetch(`/api/expenses/${expense.id}/upload`, {
                method: 'POST',
                headers: { 'Authorization': 'Bearer ' + Api.getToken() },
                body: formData
              });
            }
          } catch(e) {
            console.warn('Erro ao gerar comprovante de rota:', e);
          }
        } else {
          const receiptFile = this._selectedReceiptFile || document.getElementById('ef-receipt')?.files?.[0];
          if (receiptFile) {
            expense.receipt_path = receiptFile.name; 
            _saveDb();
            const formData = new FormData();
            formData.append('file', receiptFile);
            try {
              await fetch(`/api/expenses/${expense.id}/upload`, {
                method: 'POST',
                headers: { 'Authorization': 'Bearer ' + Api.getToken() },
                body: formData
              });
            } catch(e) {
              console.warn('Erro ao subir anexo:', e);
            }
          }
        }


        if (submit) {
          await Api.submitExpense(expense.id);
          toast('Despesa criada e enviada para aprovação!', 'success');
        } else {
          toast('Rascunho salvo!', 'success');
        }
      }
      if (isKm && this._kmData && this._kmData.dest) {
        Api.addRecentAddress({ address: this._kmData.dest }).catch(e => console.warn('Erro ao salvar endereço recente:', e));
      }
      Modal.close();
      this.loadExpenses();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      this._selectedReceiptFile = null;
      this._currentAuditData = null;
      saveBtn.disabled = false;
      saveBtn.textContent = id ? '💾 Salvar e Enviar' : '📤 Salvar e Enviar';
    }
  },


  exportSelected() {
    const checkedBoxes = [...document.querySelectorAll('.exp-checkbox:checked')];
    if (checkedBoxes.length === 0) {
      toast('Selecione ao menos uma despesa para exportar', 'warning');
      return;
    }
    const checked = checkedBoxes.map(cb => parseInt(cb.value));
    const allSelectedExps = checked.map(id => (this.loadedExpenses || []).find(e => e.id === id)).filter(Boolean);

    // Bloquear se houver despesas pendentes de aprovação ou rejeitadas
    const invalidExps = allSelectedExps.filter(e => e.status === 'aguardando_aprovacao' || e.status === 'rejeitado' || e.status === 'rascunho' || e.status === 'a_enviar');
    if (invalidExps.length > 0) {
      toast('Apenas despesas aprovadas (aguardando finalização) ou finalizadas podem ser exportadas. Despesas pendentes de aprovação ou rejeitadas não podem ser incluídas.', 'warning', 5000);
      return;
    }

    // Permitir para exportação despesas com status finalizado, aguardando_finalizacao ou aprovado
    const exportableExps = allSelectedExps.filter(e => e.status === 'finalizado' || e.status === 'aguardando_finalizacao' || e.status === 'aprovado');
    if (exportableExps.length === 0) {
      toast('Apenas despesas com status Finalizado pelo Financeiro ou Aprovada (Aguardando Finalização) podem ser exportadas.', 'warning');
      return;
    }

    const exportableIds = exportableExps.map(e => e.id);
    sessionStorage.setItem('ml_export_ids', JSON.stringify(exportableIds));
    sessionStorage.setItem('ml_export_expenses', JSON.stringify(exportableExps));
    navigate('exports');
  },

  async bulkApproveExpenses() {
    const checkedBoxes = [...document.querySelectorAll('.exp-checkbox:checked')];
    if (checkedBoxes.length === 0) {
      toast('Selecione ao menos uma despesa para aprovar.', 'warning');
      return;
    }
    const checked = checkedBoxes.map(cb => parseInt(cb.value));
    const allSelectedExps = checked.map(id => (this.loadedExpenses || []).find(e => e.id === id)).filter(Boolean);
    const eligibleExps = allSelectedExps.filter(e => e.status === 'aguardando_aprovacao');

    if (eligibleExps.length === 0) {
      toast('Nenhuma das despesas selecionadas está com status "Aguardando Aprovação".', 'warning');
      return;
    }

    const count = eligibleExps.length;
    const confirmMsg = `Deseja aprovar ${count} despesa(s) selecionada(s)?`;

    Modal.confirm('Aprovação em Lote', confirmMsg, async () => {
      try {
        const eligibleIds = eligibleExps.map(e => e.id);
        const res = await Api.bulkApproveExpenses(eligibleIds);
        toast(res.message || `${res.approved_count} despesa(s) aprovada(s) com sucesso!`, 'success');
        this.loadExpenses();
        if (window.DashboardPage && typeof DashboardPage.render === 'function') {
          DashboardPage.render();
        }
      } catch (err) {
        toast('Erro ao aprovar despesas em lote: ' + (err.message || err), 'error');
      }
    });
  },

  bulkSendSienge() {
    const checked = [...document.querySelectorAll('.exp-checkbox:checked')].map(cb => parseInt(cb.value));
    if (checked.length === 0) {
      toast('Selecione ao menos uma despesa para enviar ao Sienge', 'warning');
      return;
    }
    
    const selectedExps = checked.map(id => (this.loadedExpenses || []).find(e => e.id === id)).filter(Boolean);
    const invalid = selectedExps.some(e => e.status !== 'finalizado');
    
    if (invalid) {
      toast('Todas as despesas selecionadas devem estar com o status FINALIZADO para criar o título.', 'warning');
      return;
    }

    const distinctUsers = new Set(selectedExps.map(e => e.user_id));
    const userCount = distinctUsers.size;
    // Parceria Avaré (CC 13901/14001) gera título separado dos demais CCs da empresa
    const isAvare = e => {
      const s = `${e.cost_center_code || ''} ${e.cost_center_name || ''}`;
      return s.includes('13901') || s.includes('14001');
    };
    const titleGroups = new Set(selectedExps.map(e => `${e.user_id}|${e.company_id}|${isAvare(e) ? 'A' : ''}`));
    const titleCount = titleGroups.size;
    const avareNote = selectedExps.some(isAvare) && selectedExps.some(e => !isAvare(e))
      ? ' As despesas da Parceria Avaré (CC 13901/14001) ficam em título separado.'
      : '';
    const confirmMsg = titleCount > 1
      ? `Você selecionou ${checked.length} despesa(s)${userCount > 1 ? ` de ${userCount} colaboradores diferentes` : ''}. Serão gerados ${titleCount} títulos no Sienge (um por colaborador e empresa).${avareNote} Deseja continuar?`
      : `Deseja gerar o título de reembolso no Sienge para as ${checked.length} despesa(s) selecionada(s)?`;

    Modal.confirm('Gerar Título no Sienge', confirmMsg, async () => {
      toast('Conectando à API do Sienge para gerar título(s)...', 'info', 6000);
      try {
        const res = await Api.bulkSendExpensesToSienge(checked);
        if (res.titles && res.titles.length > 1) {
          const listHtml = res.titles.map(t => `
            <li style="margin-bottom:6px;">
              <strong>${escHtml(t.user_name)}:</strong> Título Nº <strong>${t.bill_id}</strong> (${t.document_number}) — ${fmt(t.total_amount)}${t.due_date_formatted ? ` <span style="color:var(--text-2);font-size:12px;">(Venc: ${t.due_date_formatted})</span>` : ''}
              ${t.pdf_uploaded ? '<span style="color:var(--green);font-size:12px;margin-left:4px;">(PDF anexado)</span>' : '<span style="color:var(--amber);font-size:12px;margin-left:4px;">(PDF pendente)</span>'}
            </li>
          `).join('');

          Modal.alert('Títulos Gerados no Sienge', `
            <div style="font-size:13.5px;color:var(--text-1);">
              <p style="margin-bottom:12px;">Foram gerados com sucesso <strong>${res.titles.length} títulos</strong> no Sienge:</p>
              <ul style="padding-left:18px;margin-bottom:12px;line-height:1.5;">${listHtml}</ul>
            </div>
          `);
        } else {
          toast(res.message || 'Título gerado com sucesso!', 'success', 5000);
        }

        this.loadExpenses();
        if (window.DashboardPage && typeof DashboardPage.render === 'function') {
          DashboardPage.render();
        }
      } catch (err) {
        toast(err.message || 'Erro ao gerar título no Sienge', 'error', 6000);
      }
    });
  },


  viewReceipt(path) {
    if (!path) {
      toast('Comprovante não disponível.', 'warning');
      return;
    }
    let cleanPath = String(path).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanPath.startsWith('uploads/')) {
      cleanPath = 'uploads/' + cleanPath;
    }
    const url = '/' + cleanPath;
    window.open(url, '_blank');
  },
};


function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function extractCity(address) {
  return ExpensesPage.extractCity(address);
}

window.extractCity = extractCity;
window.ExpensesPage = ExpensesPage;
