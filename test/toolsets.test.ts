import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

import {buildTools, deniedBy, indexOperations, loadSpec, READ_ONLY_POSTS, TOOLSETS as BUILD_TOOLSETS} from '../scripts/build-tools.mjs';
import {API_TOOLS} from '../src/generated/tools.js';
import {handleCall} from '../src/server.js';
import {LEGACY_TOOLSET_ALIASES, parseToolsets, TOOLSETS} from '../src/toolsets.js';
import {connect, fakeApi, KEYS, QA} from './helpers.js';

const denylist = JSON.parse(readFileSync(new URL('../denylist.json', import.meta.url), 'utf8'));
const specFile = new URL('../openapi/1platform-api.json', import.meta.url);

describe('toolsets por vertical', () => {
  it('la lista del generador y la del servidor son la misma', () => expect([...TOOLSETS]).toEqual(BUILD_TOOLSETS));
  it('toda tool tiene un toolset conocido y ningún toolset queda vacío', () => {
    for (const tool of API_TOOLS) expect(TOOLSETS).toContain(tool.toolset);
    for (const set of TOOLSETS) expect(API_TOOLS.some((t) => t.toolset === set)).toBe(true);
  });
  it('sin selección = todas; con selección suma siempre account', () => {
    expect(parseToolsets(undefined)).toBeUndefined();
    expect(parseToolsets(' all ')).toBeUndefined();
    expect(parseToolsets(' todos ')).toBeUndefined();
    expect([...parseToolsets('Payments, shipping')!].sort()).toEqual(['account', 'payments', 'shipping']);
    expect(() => parseToolsets('payments,payroll')).toThrow(/payroll/);
  });
  it('los nombres en español de 0.3.0 siguen funcionando como alias', () => {
    expect([...parseToolsets('Pagos, envios')!].sort()).toEqual(['account', 'payments', 'shipping']);
    expect([...parseToolsets('cuenta,cupones,payments')!].sort()).toEqual(['account', 'coupons', 'payments']);
    for (const [alias, name] of Object.entries(LEGACY_TOOLSET_ALIASES)) {
      expect(TOOLSETS).toContain(name);
      expect(TOOLSETS as readonly string[]).not.toContain(alias);
    }
    expect(() => parseToolsets('pagos,nomina')).toThrow(/nomina/);
  });
  it('tools/list con un toolset lista sólo esa vertical más account y la documentación', async () => {
    const {client} = await connect({fetch: fakeApi().fetch, credentials: KEYS, toolsets: parseToolsets('shipping')});
    const names = (await client.listTools()).tools.map((t) => t.name);
    const expected = API_TOOLS.filter((t) => t.toolset === 'shipping' || t.toolset === 'account').map((t) => t.name);
    expect(names.sort()).toEqual(['api_get_operation', 'docs_get_page', 'docs_search', ...expected].sort());
  });
  it('llamar una tool de un toolset apagado no toca la red', async () => {
    const api = fakeApi();
    const r = await handleCall('listInvoices', {businessId: 'b1'}, {credentials: KEYS, apiBase: 'https://api-qa.1platform.pro/api/v1', fetch: api.fetch, broker: undefined as never, docs: undefined as never, toolsets: parseToolsets('shipping')});
    expect(r.isError).toBe(true);
    expect(api.calls).toHaveLength(0);
  });
});

describe('denylist por método (retiros y dominios: se leen, no se escriben)', () => {
  it('GET bajo un prefijo de escritura se permite; POST se niega', () => {
    expect(deniedBy(denylist, 'getCashOutSummary', '/api/v1/users/cash-out/summary', 'GET')).toBeUndefined();
    expect(deniedBy(denylist, 'requestCashOutPayout', '/api/v1/users/cash-out/payouts', 'POST')).toMatch(/write under/);
    for (const [operationId, path, method] of [
      ['transferDomain', '/api/v1/domains/transfer', 'POST'], ['renewDomain', '/api/v1/domains/{domain_id}/renew', 'POST'],
      ['setDomainContact', '/api/v1/domains/contact', 'PUT'],
      // The exception is exact: another path, method or operation stays denied.
      ['registerDomain', '/api/v1/domains/transfer', 'POST'], ['registerDomain', '/api/v1/domains', 'PUT'], ['otherOperation', '/api/v1/domains', 'POST'],
    ]) expect(deniedBy(denylist, operationId, path, method), `${operationId} ${method} ${path}`).toMatch(/write under/);
    expect(deniedBy(denylist, 'registerDomain', '/api/v1/domains', 'POST')).toBeUndefined();
    // oportunidades-de-busqueda: measured numbers come from a measuring job, never from a model.
    expect(deniedBy(denylist, 'saveProspectingRecordMeasurements', '/api/v1/prospecting/goals/x/records/measurements', 'POST')).toMatch(/operationId/i);
    // autoridad-de-marca: it charges balance and writes to third parties. Its reads are out too.
    expect(deniedBy(denylist, 'listAuthorityWatches', '/api/v1/authority/watches', 'GET')).toMatch(/path prefix/);
    expect(deniedBy(denylist, 'approveAuthorityAction', '/api/v1/authority/actions/x/approve', 'POST')).toMatch(/path prefix/);
  });
  it('el manifiesto no puede sumar un retiro ni renovar un dominio', () => {
    for (const operationId of ['requestCashOutPayout', 'renewDomain']) {
      const {errors} = buildTools(loadSpec(specFile), {tools: [{operationId, readOnly: false, toolset: 'payouts'}]}, denylist);
      expect(errors.join()).toMatch(/denylist/);
    }
  });
  it('readOnly exige GET y el toolset tiene que existir', () => {
    expect(buildTools(loadSpec(specFile), {tools: [{operationId: 'stopAgentRun', readOnly: true, toolset: 'agentes'}]}, denylist).errors.join()).toMatch(/readOnly but POST/);
    expect(buildTools(loadSpec(specFile), {tools: [{operationId: 'listAgents', readOnly: true, toolset: 'nomina'}]}, denylist).errors.join()).toMatch(/toolset/);
  });
  it('a POST only passes as read-only when it is on the closed list (vertical-data: queryData)', () => {
    expect([...READ_ONLY_POSTS]).toEqual(['queryData', 'checkDeliveryCodAvailability']);
    const ok = buildTools(loadSpec(specFile), {tools: [{operationId: 'queryData', readOnly: true, toolset: 'data'}]}, denylist);
    expect(ok.errors).toEqual([]);
    expect(ok.tools[0]).toMatchObject({method: 'POST', readOnly: true});
    // The other two POST endpoints of the same vertical do NOT get through that door.
    for (const operationId of ['queryDataBatch', 'createDataDashboard']) {
      expect(buildTools(loadSpec(specFile), {tools: [{operationId, readOnly: true, toolset: 'data'}]}, denylist).errors.join()).toMatch(/readOnly but POST/);
    }
  });
  it('the shipping toolset only reads, cash-on-delivery availability included (cod-rango RCM-05)', () => {
    expect(API_TOOLS.filter((t) => t.toolset === 'shipping').map((t) => [t.name, t.readOnly]).sort()).toEqual([
      ['checkDeliveryCodAvailability', true], ['getDelivery', true],
      ['getDeliveryOptions', true], ['getDeliverySettlement', true], ['listDeliveries', true], ['listDeliveryGeoStates', true],
    ]);
    const cod = API_TOOLS.find((t) => t.name === 'checkDeliveryCodAvailability')!;
    expect(cod.method).toBe('POST');
    expect(cod.bodyParams).toEqual(expect.arrayContaining(['branch_id', 'dropoff', 'weight_grams', 'cod_amount']));
  });
  it('sitios de contenido (SCM-10): el toolset sites lee módulos, referidos, páginas, tema, condiciones, fichas y reportes, y sólo escribe lo revisado', () => {
    const siteTools = API_TOOLS.filter((t) => t.toolset === 'sites');
    const content = ['getWebsiteContentReadiness', 'getWebsiteListing', 'getWebsiteModules', 'getWebsiteReferralStats', 'getWebsiteTheme',
      'listWebsiteDirectoryListings', 'listWebsiteDirectoryReports', 'listWebsitePages', 'listWebsiteReferrals'];
    for (const name of content) expect(siteTools.find((t) => t.name === name)?.readOnly, name).toBe(true);
    expect(siteTools.filter((t) => !t.readOnly).map((t) => t.name).sort()).toEqual(['checkWebsiteBlogProvisioning', 'createSelfServiceBlog',
      'delegateWebsiteDomain', 'importWebsiteDirectoryListings', 'startTenantProvisioning', 'updateWebsiteDirectoryStructure']);
  });
  it('mcp-sitios-de-contenido: delegar no acepta nameservers y la estructura no puede tocar otra cosa', () => {
    const delegate = API_TOOLS.find((t) => t.name === 'delegateWebsiteDomain')!;
    expect(Object.keys(delegate.inputSchema.properties)).toEqual(['website_id']);
    expect(delegate.description).toMatch(/e-mail/);
    const structure = API_TOOLS.find((t) => t.name === 'updateWebsiteDirectoryStructure')!;
    expect([...structure.bodyParams].sort()).toEqual(['categories', 'fields', 'sections', 'sources']);
    const sections = structure.inputSchema.properties.sections as {anyOf: {items?: {enum: string[]}}[]};
    expect(sections.anyOf[0].items!.enum).toEqual(['open_now', 'quick_answers', 'distance']);
    expect(structure.inputSchema.required).toEqual(['website_id']);
    for (const list of structure.bodyParams) expect((structure.inputSchema.properties[list] as {default?: unknown}).default ?? null, list).toBeNull();
    expect(API_TOOLS.some((t) => t.name === 'setDomainNameservers')).toBe(false);
    const spec = {paths: {'/api/v1/domains/{domain_id}/nameservers': {put: {operationId: 'setDomainNameservers', responses: {}}}}};
    expect(buildTools(spec, {tools: [{operationId: 'setDomainNameservers', readOnly: false, toolset: 'domains'}]}, denylist).errors.join()).toMatch(/denylist/);
  });
  it('mcp-sitios-de-contenido: el alta de un sitio no devuelve sus tokens', () => {
    expect(API_TOOLS.find((t) => t.name === 'createSelfServiceBlog')!.redact).toEqual(['token', 'token_expiry', 'refresh_token_created_at']);
  });
  it('mcp-sitios-de-contenido: poner un agente a cargo avisa del gasto, y correrlo, crearlo a mano o borrar queda fuera', () => {
    expect(API_TOOLS.find((t) => t.name === 'setAgentBudget')!.description).toMatch(/AUTHORIZES SPENDING/);
    expect(API_TOOLS.find((t) => t.name === 'installCatalogTemplate')!.description).toMatch(/born ACTIVE/);
    for (const name of ['triggerAgentRun', 'createAgent', 'deleteAgent', 'updateContentTarget', 'deleteContentTarget']) {
      expect(denylist.operationIds, name).toContain(name);
      expect(API_TOOLS.some((t) => t.name === name), name).toBe(false);
    }
  });
  it('oneplatform-mcp#58: los planes de contenido se leen y un tema sólo se descarta; aprobar, generar, crear y archivar quedan fuera', () => {
    for (const name of ['listContentPlans', 'getContentPlan']) {
      expect(API_TOOLS.find((t) => t.name === name), name).toMatchObject({method: 'GET', readOnly: true, toolset: 'agents'});
    }
    const review = API_TOOLS.find((t) => t.name === 'reviewContentKeyword')!;
    expect(review).toMatchObject({readOnly: false, toolset: 'agents', restrict: {status: ['rejected']}});
    expect((review.inputSchema.properties.status as {enum: string[]}).enum).toEqual(['rejected']);
    expect(review.inputSchema.required).toContain('status');
    expect(review.description).toMatch(/only DISCARDS/);
    for (const name of ['generateContentArticle', 'createContentPlan', 'archiveContentPlan']) {
      expect(denylist.operationIds, name).toContain(name);
      expect(API_TOOLS.some((t) => t.name === name), name).toBe(false);
    }
  });
  it('importar fichas: la descripción y el esquema obligan a previsualizar (dry_run=true por defecto) antes de escribir y trae el tope de filas', () => {
    const tool = API_TOOLS.find((t) => t.name === 'importWebsiteDirectoryListings')!;
    expect(tool.method).toBe('POST');
    expect(tool.description).toMatch(/ALWAYS preview first/);
    expect(tool.description).toMatch(/defaults to true/);
    expect(tool.description).toMatch(/explicit dry_run=false/);
    expect((tool.inputSchema.properties as Record<string, {default?: boolean}>).dry_run.default).toBe(true);
    expect(tool.description).toMatch(/confirm/i);
    expect(tool.bodyParams).toEqual(expect.arrayContaining(['dry_run', 'rows']));
    expect((tool.inputSchema.properties as Record<string, {maxItems?: number}>).rows.maxItems).toBe(200);
  });
  it('admite fotografías y su descripción por fila de importación', () => {
    const tool = API_TOOLS.find((t) => t.name === 'importWebsiteDirectoryListings')!;
    expect(tool.inputSchema.properties).toMatchObject({
      rows: {items: {properties: {photo: expect.any(Object), photo_alt: expect.any(Object)}}},
    });
  });
  it('reserva la propuesta y el correo para el titular y excluye la solicitud anónima', () => {
    const id = 'requestSiteDirectoryListing';
    expect(deniedBy(denylist, id, '/api/v1/sites/{slug}/directory/requests', 'POST')).toMatch(/path prefix/);
    expect(API_TOOLS.some((tool) => tool.name === id)).toBe(false);
    expect(API_TOOLS.find((t) => t.name === 'listWebsiteDirectoryReports')!.redact)
      .toEqual(expect.arrayContaining(['email', 'proposal']));
  });
  it('sitios de contenido: ninguna escritura del dueño sobre el sitio público ni las lecturas anónimas se exponen (denylist)', () => {
    const out = ['patchWebsiteModules', 'createWebsiteReferral', 'updateWebsiteReferral', 'deleteWebsiteReferral', 'putWebsitePage', 'putWebsiteTheme',
      'saveSiteTheme', 'updateSiteTheme', 'deleteSiteTheme', 'createWebsiteDirectoryListing', 'replaceWebsiteDirectoryListing',
      'deleteWebsiteDirectoryListing', 'updateWebsiteDirectoryReport', 'updateWebsiteListingStatus', 'listWebsiteStoreProducts', 'listSiteThemes'];
    for (const name of out) {
      expect(denylist.operationIds, name).toContain(name);
      expect(API_TOOLS.some((t) => t.name === name), name).toBe(false);
    }
    expect(denylist.pathPrefixes).toContain('/api/v1/sites');
    expect(API_TOOLS.some((t) => t.path.startsWith('/api/v1/sites'))).toBe(false);
  });
  it('the data toolset only reads: catalog, query and dashboards', () => {
    expect(API_TOOLS.filter((t) => t.toolset === 'data').map((t) => [t.name, t.readOnly]).sort()).toEqual([
      ['getDataCatalog', true], ['listDataDashboards', true], ['queryData', true],
    ]);
  });
  it('las escrituras del manifiesto son exactamente las revisadas (ninguna factura; las que cobran en el acto son searchKnowledge y registerDomain, y su descripción lo dice)', () => {
    expect(API_TOOLS.filter((t) => !t.readOnly).map((t) => t.name).sort()).toEqual([
      // registerEmbedDomain y removeEmbedDomain (dominios-para-cobro-embebido) abren una solicitud al equipo; no cobran ni mueven dinero.
      // installCatalogTemplate y setAgentBudget (mcp-sitios-de-contenido) autorizan un tope de gasto, no cobran: su descripción lo dice.
      // createSocialMediaUpload (video por partes): `restrict` deja send_to=storage; los bytes nunca viajan en los argumentos.
      'abortSocialMediaUpload', 'acceptSocialSpaceInvitation', 'archiveSubscriptionPlan', 'assignTask', 'bookAppointment', 'cancelAppointment', 'cancelMerchantSubscription', 'cancelPaymentLink',
      'cancelSocialPost', 'cancelTerminalRequest', 'checkWebsiteBlogProvisioning', 'completeAppointment', 'completeSocialMediaUpload', 'createBookingLink', 'createContentTarget',
      // createMailThread y replyToMailThread (oneplatform-mcp#73) envían correo real: su descripción exige confirmarlo.
      // inviteSocialSpaceMember (#72) sólo invita editores; updateSocialAccountPageProfile (#75, #79) lee antes de escribir.
      'createCoupon', 'createCustomer', 'createMailThread', 'createMyIntakeLink', 'createPaymentLink', 'createProspectingGoalType', 'createProspectingProspect',
      // Objetivos con columnas propias (oneplatform-mcp#90): tipos, objetivo y fichas; ninguna envía mensajes ni cobra.
      'createProspectingRecord', 'createProspectingTrackedGoal', 'createSelfServiceBlog',
      // createStudioOrder (oneplatform-mcp#27, decisión del dueño): el pedido no cobra al crearse; se cobra al entregar.
      'createSocialMediaUpload', 'createSocialPost', 'createStudioOrder', 'createSubscriptionInvitation', 'createSubscriptionPlan', 'createSubtask', 'createTask', 'createTerminalRequest',
      'delegateWebsiteDomain', 'importProspectingProspects', 'importProspectingRecords', 'importWebsiteDirectoryListings', 'installCatalogTemplate', 'inviteSocialSpaceMember', 'moveProspectingRecord', 'publishSubscriptionPlan',
      'reassignAppointment',
      // registerDomain (decisión del dueño, 2026-12-27) cobra en el acto: exige expected_total y request_id.
      'registerDomain', 'registerEmbedDomain', 'removeEmbedDomain', 'replyToMailThread', 'rescheduleAppointment', 'rescheduleSocialPost',
      // reviewContentKeyword (oneplatform-mcp#58) sólo descarta: `restrict` deja status=rejected; aprobar, que termina en un artículo cobrado, queda fuera.
      'reviewContentKeyword',
      // Revisión de redes: ninguna cobra. Una revisión puede corregir enlaces públicos: su descripción lo dice.
      'runSocialReview', 'searchKnowledge',
      'setAgentBudget', 'setAgentWebsites', 'setSocialReviewAccount', 'setSocialReviewNetworkUse',
      // startTenantProvisioning sólo crea sitios de contenido propios, sobre un dominio ya comprado.
      'startTenantProvisioning', 'stopAgentRun', 'submitSocialPost', 'updateAgent', 'updateBranch', 'updateCoupon', 'updateCustomer', 'updateProspectingGoalType', 'updateProspectingRecord',
      'updateSocialAccountPageProfile', 'updateSocialPost', 'updateSocialReviewSettings', 'updateSubscriptionPlan', 'updateSubtaskStatus', 'updateTask', 'updateTelemetryIssue', 'updateTerminalRequest',
      'updateWebsiteDirectoryStructure', 'uploadSocialMedia',
    ]);
  });
  it('cupones: las rutas de máquina, el canje de saldo y el protocolo de canje están en la denylist', () => {
    expect(deniedBy(denylist, 'redeemBalanceCoupon', '/api/v1/users/coupons/redeem', 'POST')).toMatch(/path prefix/);
    expect(deniedBy(denylist, 'reserveStoreCoupon', '/api/v1/integrations/coupons/stores/{slug}/redemptions', 'POST')).toMatch(/path prefix/);
    expect(deniedBy(denylist, 'reserveCoupon', '/api/v1/coupons/redemptions', 'POST')).toMatch(/path prefix/);
    expect(deniedBy(denylist, 'confirmCouponRedemption', '/api/v1/coupons/redemptions/{redemption_id}/confirm', 'POST')).toMatch(/path prefix/);
    expect(deniedBy(denylist, 'createPlatformCoupon', '/api/v1/platform/coupons', 'POST')).toMatch(/path prefix/);
    expect(deniedBy(denylist, 'createCouponBatch', '/api/v1/coupons/batches', 'POST')).toMatch(/operationId/);
    expect(deniedBy(denylist, 'listCoupons', '/api/v1/coupons', 'GET')).toBeUndefined();
  });
  it('crecimiento: /growth y /platform/growth quedan fuera enteros, lecturas incluidas (VCR-10 CA-2)', () => {
    const spec = loadSpec(specFile);
    const growth = [...indexOperations(spec).entries()].filter(([, o]) => /^\/api\/v1\/(platform\/)?growth(\/|$)/.test(o.path));
    expect(growth.length).toBeGreaterThan(0);
    for (const [id, o] of growth) expect(deniedBy(denylist, id, o.path, o.method), `${o.method} ${o.path}`).toMatch(/path prefix/);
    expect(deniedBy(denylist, 'getGrowthCatalog', '/api/v1/growth/catalog', 'GET')).toMatch(/path prefix/);
    expect(deniedBy(denylist, 'listPlatformGrowthOrders', '/api/v1/platform/growth/orders', 'GET')).toMatch(/path prefix/);
    expect(API_TOOLS.some((t) => /\/growth(\/|$)/.test(t.path))).toBe(false);
  });
  it('plan desde tu web: los paquetes de anuncios y su puente de máquina quedan fuera, lecturas incluidas (MAW-09)', () => {
    for (const [id, path, method] of [
      ['getAdsPackageQuote', '/api/v1/ads/packages/quote', 'GET'],
      ['listAdsPackages', '/api/v1/ads/packages', 'GET'],
      ['getAdsPackage', '/api/v1/ads/packages/{package_id}', 'GET'],
      ['createAdsPackage', '/api/v1/ads/packages', 'POST'],
      ['listActionableAdsPackages', '/api/v1/integrations/ads-packages/orders/actionable', 'GET'],
      ['deliverAdsPackage', '/api/v1/integrations/ads-packages/orders/{order_id}/deliver', 'POST'],
    ] as const) expect(deniedBy(denylist, id, path, method), `${method} ${path}`).toMatch(/path prefix/);
    expect(denylist.pathPrefixes).toContain('/api/v1/integrations/ads-packages');
    expect(API_TOOLS.some((t) => /^\/api\/v1\/(ads\/packages|integrations\/ads-packages)(\/|$)/.test(t.path))).toBe(false);
  });
  it('publicidad (oneplatform-mcp#52): sólo tres lecturas; toda otra operación de /ads sigue negada', () => {
    const open = ['getAdsSettings', 'listAdsAccountLinks', 'listAdsSearchAccountCandidates'];
    const underAds = (path: string) => /^\/api\/v1\/ads(\/|$)/.test(path);
    const exposed = API_TOOLS.filter((t) => t.toolset === 'ads' || underAds(t.path));
    expect(exposed.map((t) => t.name).sort()).toEqual(open);
    for (const t of exposed) expect(t, t.name).toMatchObject({method: 'GET', readOnly: true, toolset: 'ads'});
    const ops = [...indexOperations(loadSpec(specFile)).entries()].filter(([, o]) => underAds(o.path));
    expect(ops.filter(([id, o]) => !deniedBy(denylist, id, o.path, o.method)).map(([id]) => id).sort()).toEqual(open);
    expect(ops.filter(([, o]) => o.method !== 'GET').length).toBeGreaterThan(0);
  });
  it('una excepción de lectura exige operationId, ruta exacta y GET, y no le gana a operationIds', () => {
    const path = '/api/v1/ads/settings';
    expect(deniedBy(denylist, 'getAdsSettings', path, 'GET')).toBeUndefined();
    expect(deniedBy(denylist, 'getAdsSettings', path, 'PUT')).toMatch(/path prefix/);
    expect(deniedBy(denylist, 'updateAdsSettings', path, 'GET')).toMatch(/path prefix/);
    expect(deniedBy(denylist, 'getAdsSettings', `${path}/history`, 'GET')).toMatch(/path prefix/);
    expect(deniedBy({...denylist, operationIds: ['getAdsSettings']}, 'getAdsSettings', path, 'GET')).toMatch(/operationId/);
  });
  it('facturación (oneplatform-mcp#51): se lee la activación; emitir, anular, activar y reparar la firma quedan fuera', () => {
    expect(API_TOOLS.find((t) => t.name === 'getInvoicingActivation')).toMatchObject({method: 'GET', readOnly: true, toolset: 'invoicing'});
    expect(API_TOOLS.filter((t) => t.toolset === 'invoicing' && !t.readOnly)).toEqual([]);
    const ops = indexOperations(loadSpec(specFile));
    for (const name of ['createInvoice', 'cancelInvoice', 'repairInvoicingCertificate', 'startInvoicingActivation',
      'startInvoicingActivationFromPortal', 'verifyInvoicingActivationOtp']) {
      const op = ops.get(name)!;
      expect(op, name).toBeDefined();
      expect(deniedBy(denylist, name, op.path, op.method), name).toMatch(/operationId/);
      expect(API_TOOLS.some((t) => t.name === name), name).toBe(false);
    }
  });
  it('cupones: ni charge_fee ni cabeceras llegan al modelo', () => {
    for (const t of API_TOOLS.filter((x) => x.toolset === 'coupons')) expect(Object.keys(t.inputSchema.properties)).not.toContain('charge_fee');
    expect(API_TOOLS.filter((x) => x.toolset === 'coupons').map((x) => x.name).sort()).toEqual(['createCoupon', 'exportCouponBatch', 'getCoupon', 'getMyStoreCoupon', 'listCoupons', 'listMyCouponStores', 'listMyStoreCoupons', 'updateCoupon']);
  });
  it('base de conocimiento: se listan fuentes, uso y sincronización y se prueba una búsqueda; subir, reindexar, borrar y cambiar la sincronización quedan fuera', () => {
    expect(API_TOOLS.filter((x) => x.path.startsWith('/api/v1/knowledge/')).map((x) => x.name).sort()).toEqual(['getKnowledgeSync', 'getKnowledgeUsage', 'listKnowledgeSources', 'searchKnowledge']);
    for (const operationId of ['createKnowledgeSource', 'reindexKnowledgeSource', 'deleteKnowledgeSource', 'updateKnowledgeSync']) {
      expect(denylist.operationIds).toContain(operationId);
      expect(denylist.$comment).toContain(operationId);
    }
    const {errors} = buildTools(loadSpec(specFile), {tools: [{operationId: 'createKnowledgeSource', readOnly: false, toolset: 'agents'}]}, denylist);
    expect(errors.join()).toMatch(/createKnowledgeSource: in the denylist/);
  });
  it('searchKnowledge cobra por llamada: pide confirmación y su descripción dice el precio', () => {
    const tool = API_TOOLS.find((t) => t.name === 'searchKnowledge')!;
    expect(tool.readOnly).toBe(false);
    expect(tool.toolset).toBe('agents');
    expect(tool.description).toMatch(/US\$0\.02/);
    expect(tool.description).toMatch(/getBalanceHistory/);
  });
  it('note del manifiesto: se suma a la descripción y tiene que ser texto no vacío', () => {
    const spec = loadSpec(specFile);
    const ok = buildTools(spec, {tools: [{operationId: 'listAgents', readOnly: true, toolset: 'agents', note: 'Nota de prueba.'}]}, denylist);
    expect(ok.errors).toEqual([]);
    expect(ok.tools[0].description).toContain('Nota de prueba.');
    for (const note of ['', '   ', 3]) {
      expect(buildTools(spec, {tools: [{operationId: 'listAgents', readOnly: true, toolset: 'agents', note}]}, denylist).errors.join()).toMatch(/note must be a non-empty string/);
    }
  });
  it('los enlaces de agenda no pueden revocar el enlace vigente (rotate fuera del esquema)', () => {
    for (const name of ['createBookingLink', 'createMyIntakeLink']) {
      const tool = API_TOOLS.find((t) => t.name === name)!;
      expect(tool.omit).toEqual(['rotate']);
      expect(Object.keys(tool.inputSchema.properties)).not.toContain('rotate');
      expect(tool.bodyParams).not.toContain('rotate');
    }
  });
  it('quedan fuera publicar ya, pagar, enviar la solicitud de terminal, aprobar y borrar', () => {
    const names = new Set(API_TOOLS.map((t) => t.name));
    for (const excluded of ['publishSocialPostNow', 'approveSocialPost', 'replySocialComment', 'resolveSocialTarget', 'reassignSocialTargetPayer',
      'deleteSocialPost', 'payStudioDebt', 'createStudioPresenter', 'deleteStudioPresenter', 'submitTerminalRequest',
      'createCouponBatch', 'createMyStoreCoupon', 'redeemBalanceCoupon', 'createKnowledgeSource', 'reindexKnowledgeSource', 'deleteKnowledgeSource', 'updateKnowledgeSync', 'reserveCoupon', 'validateCoupon', 'confirmCouponRedemption', 'releaseCouponRedemption',
      'deleteTask', 'deleteTaskAttachment', 'quoteCashOutPayout', 'requestCashOutPayout']) {
      expect(names.has(excluded)).toBe(false);
    }
  });
  it('el secreto de medición de la analítica se quita de la respuesta', () => {
    expect(API_TOOLS.find((t) => t.name === 'getAnalyticsStatus')!.redact).toEqual(['mp_secret_id', 'mp_secret_masked']);
  });
});

describe('oneplatform-mcp#90 goals with their own columns', () => {
  const tool = (name: string) => API_TOOLS.find((t) => t.name === name)!;
  const cards = ['getProspectingTrackingBoard', 'listProspectingRecords', 'getProspectingRecord', 'createProspectingRecord', 'updateProspectingRecord', 'moveProspectingRecord'];

  it('every tool that answers with a card removes its contact', () => {
    for (const name of cards) expect(tool(name).redact, name).toContain('contact');
  });

  it('a card reaches the client without the contact, also inside the columns of the board', async () => {
    const card = {id: 'r1', title: 'epubera', contact: 'Ana 5555 1234', notes: 'n'};
    const api = fakeApi(() => ({status: 200, body: {success: true, data: {columns: [{items: [card]}], items: [card], record: card}, msg: 'ok'}}));
    const {client} = await connect({fetch: api.fetch, credentials: KEYS});
    const out = JSON.stringify(await client.callTool({name: 'getProspectingTrackingBoard', arguments: {goal_id: '6b31589f736df9139d9e3b64'}}));
    expect(out).toContain('epubera');
    expect(out).not.toContain('5555');
  });

  it('a move sends the column it was seen in, so a card somebody moved meanwhile is not overwritten', async () => {
    expect(tool('moveProspectingRecord').inputSchema.required).toEqual(expect.arrayContaining(['from', 'to']));
    expect(tool('updateProspectingRecord').inputSchema.required).toContain('rev');
    const api = fakeApi();
    const {client} = await connect({fetch: api.fetch, credentials: KEYS});
    await client.callTool({name: 'moveProspectingRecord', arguments: {record_id: '6b3158f1736df9139d9e3b66', from: 'detected', to: 'published'}});
    const sent = api.calls.at(-1)!;
    expect(sent.url).toBe(`${QA}/prospecting/records/6b3158f1736df9139d9e3b66/move`);
    expect(JSON.parse(sent.body!)).toEqual({from: 'detected', to: 'published'});
  });

  it('measurements stay out: they come from a measured source', () => {
    expect(API_TOOLS.map((t) => t.name)).not.toContain('saveProspectingRecordMeasurements');
  });
});
