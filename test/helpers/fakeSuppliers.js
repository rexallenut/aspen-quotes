// Stand-in SanMar (SOAP) and S&S (REST) servers for tests. Records orders it receives. Port: argv[2] or MOCK_PORT.
const http = require('http');
const PORT = Number(process.argv[2] || process.env.MOCK_PORT || 4600);
const SM = { customer: '123456', user: 'aspenapi', pass: 'sm-secret' };
const SS = { account: '98765', key: 'ss-key-abc' };
const orders = [];
const mode = { fail: null, slow: 0 };

const smProducts = {
  NL6210: { brand: 'Next Level', title: 'Next Level Unisex CVC Crew', colors: [['Cool Blue', 'COOL BLUE'], ['Light Blue', 'LIGHT BLUE'], ['Black', 'BLACK'], ['Royal', 'ROYAL']], sizes: ['XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL'] },
  PC54: { brand: 'Port & Company', title: 'Port & Company Core Cotton Tee', colors: [['Navy', 'NAVY'], ['Athletic Heather', 'ATH HEATHER']], sizes: ['S', 'M', 'L', 'XL', '2XL'] },
  K500: { brand: 'Port Authority', title: 'Port Authority Silk Touch Polo', colors: [['Black', 'BLACK'], ['Navy', 'NAVY']], sizes: ['S', 'M', 'L', 'XL', '2XL'] },
  C112: { brand: 'Port Authority', title: 'Port Authority Snapback Trucker Cap', colors: [['Black', 'BLACK']], sizes: ['OSFA'] }
};
const smPrice = (size) => (['XXL', '2XL'].includes(size) ? 6.1 : size === '3XL' ? 7.2 : 4.25);
const x = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const soap = (op, inner) => `<?xml version="1.0" ?><S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body><ns2:${op}Response xmlns:ns2="http://impl.webservice.integration.sanmar.com/"><return>${inner}</return></ns2:${op}Response></S:Body></S:Envelope>`;
const tag = (xml, name) => { const m = xml.match(new RegExp(`<(?:\\w+:)?${name}>([\\s\\S]*?)</(?:\\w+:)?${name}>`)); return m ? m[1].replace(/&amp;/g, '&') : ''; };

function sanmar(path, body, res) {
  const op = (body.match(/<\w+:(get\w+)>/) || [])[1];
  const okCreds = op === 'getInventoryQtyForStyleColorSize'
    ? tag(body, 'arg0') === SM.customer && tag(body, 'arg1') === SM.user && tag(body, 'arg2') === SM.pass
    : tag(body, 'sanMarCustomerNumber') === SM.customer && tag(body, 'sanMarUserName') === SM.user && tag(body, 'sanMarUserPassword') === SM.pass;
  res.writeHead(200, { 'Content-Type': 'text/xml' });
  if (!okCreds) return res.end(soap(op, '<errorOccured>true</errorOccured><message>User authentication failed</message>'));
  if (op === 'getProductInfoByStyleColorSize' || op === 'getPricing') {
    const style = tag(body, 'style').toUpperCase(), p = smProducts[style];
    if (!p) return res.end(soap(op, '<errorOccured>true</errorOccured><message>No products found for the given input.</message>'));
    let items = '', key = 1000;
    for (const [color, cat] of p.colors) for (const [i, size] of p.sizes.entries()) {
      key++;
      if (op === 'getPricing') items += `<listResponse><color>${x(cat)}</color><size>${size}</size><style>${style}</style><inventoryKey>${key}</inventoryKey><sizeIndex>${i + 1}</sizeIndex><piecePrice>${smPrice(size) + 1}</piecePrice><myPrice>${smPrice(size)}</myPrice><casePrice>${smPrice(size) + 0.5}</casePrice></listResponse>`;
      else items += `<listResponse><productBasicInfo><brandName>${x(p.brand)}</brandName><catalogColor>${x(cat)}</catalogColor><color>${x(color)}</color><inventoryKey>${key}</inventoryKey><productTitle>${x(p.title)}</productTitle><size>${size}</size><sizeIndex>${i + 1}</sizeIndex><style>${style}</style><uniqueKey>${key}${i}</uniqueKey></productBasicInfo><productImageInfo><colorSquareImage>https://cdnm.sanmar.com/swatch/${key}.jpg</colorSquareImage><colorSwatchImage>https://cdnm.sanmar.com/catalog/${style}_chart.jpg</colorSwatchImage><frontFlat>https://cdnm.sanmar.com/flat/${key}_f.jpg</frontFlat><backFlat>https://cdnm.sanmar.com/flat/${key}_b.jpg</backFlat></productImageInfo><productPriceInfo><piecePrice>${smPrice(size) + 1}</piecePrice><casePrice>${smPrice(size) + 0.5}</casePrice></productPriceInfo></listResponse>`;
    }
    return res.end(soap(op, `<errorOccured>false</errorOccured>${items}<message></message>`));
  }
  if (op === 'getInventoryQtyForStyleColorSize') {
    const style = tag(body, 'arg3').toUpperCase(), cat = tag(body, 'arg4'), p = smProducts[style];
    if (!p) return res.end(soap(op, '<errorOccurred>true</errorOccurred><message>No inventory</message>'));
    const skus = p.sizes.map((size, i) => `<sku><color>${x(cat)}</color><size>${size}</size><whse><whseID>1</whseID><whseName>Seattle</whseName><qty>${size === 'S' ? 10 : 500 + i}</qty></whse><whse><whseID>4</whseID><whseName>Reno</whseName><qty>${size === 'S' ? 2 : 300}</qty></whse></sku>`).join('');
    return res.end(soap(op, `<errorOccurred>false</errorOccurred><message></message><response><style>${style}</style><skus>${skus}</skus></response>`));
  }
  res.end(soap('unknown', '<errorOccured>true</errorOccured><message>unknown operation</message>'));
}

const ssStyles = [
  { styleID: 39, partNumber: '00760', brandName: 'Gildan', styleName: '5000', title: 'Heavy Cotton™ T-Shirt' },
  { styleID: 4120, partNumber: '01230', brandName: 'BELLA + CANVAS', styleName: '3001', title: 'Unisex Jersey Tee' },
  { styleID: 40, partNumber: '00761', brandName: 'Gildan', styleName: '5000B', title: 'Heavy Cotton™ Youth T-Shirt' },
  { styleID: 41, partNumber: '00762', brandName: 'Gildan', styleName: '5000L', title: 'Heavy Cotton™ Women\'s T-Shirt' },
  { styleID: 42, partNumber: '00770', brandName: 'Gildan', styleName: '18500', title: 'Heavy Blend™ Hooded Sweatshirt' },
  { styleID: 5001, partNumber: '02210', brandName: 'Next Level', styleName: '6210', title: 'Unisex CVC T-Shirt' },
  { styleID: 5002, partNumber: '02240', brandName: 'Next Level', styleName: '6240', title: 'Unisex CVC Crew' },
  { styleID: 5003, partNumber: '02360', brandName: 'Next Level', styleName: '3600', title: 'Unisex Cotton T-Shirt' },
  { styleID: 500, partNumber: '37430', brandName: 'Bulwark', styleName: 'PEJ4', title: 'Flame Resistant Denim Jean' },
  { styleID: 77, partNumber: '00500', brandName: 'JERZEES', styleName: '500', title: 'Basic Tee' },
  { styleID: 6100, partNumber: '01717', brandName: 'Comfort Colors', styleName: '1717', title: 'Garment-Dyed Heavyweight T-Shirt' },
  { styleID: 6200, partNumber: '00112', brandName: 'Richardson', styleName: '112', title: 'Snapback Trucker Cap' },
  { styleID: 6300, partNumber: '05000', brandName: 'Other Brand', styleName: '5000', title: 'Not the Gildan one' }
];
let catalogCalls = 0;
function ssProducts(st) {
  const out = []; let n = 0;
  for (const color of ['Navy', 'Black', 'Sport Grey']) for (const [i, size] of ['S', 'M', 'L', 'XL', '2XL'].entries()) {
    n++;
    out.push({ sku: `B${st.partNumber}${String(n).padStart(3, '0')}`, styleID: st.styleID, brandName: st.brandName, styleName: st.styleName, colorName: color, colorCode: color.slice(0, 2).toUpperCase(),
      colorSwatchImage: `Images/ColorSwatch/${n}_fm.jpg`, colorFrontImage: `Images/Color/${st.styleID}_${color.replace(/ /g, '')}_f.jpg`, colorBackImage: `Images/Color/${st.styleID}_${color.replace(/ /g, '')}_b.jpg`, color1: color === 'Navy' ? '#1f2a44' : '', sizeName: size, sizeOrder: `B${i}`, piecePrice: 3.5, customerPrice: size === '2XL' ? 4.9 : 2.95, qty: 1200,
      warehouses: [{ warehouseAbbr: 'NV', qty: 700 }, { warehouseAbbr: 'KS', qty: 500 }] });
  }
  return out;
}
function ss(req, url, body, res) {
  const auth = 'Basic ' + Buffer.from(`${SS.account}:${SS.key}`).toString('base64');
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.headers.authorization !== auth) return send(401, { message: 'Unauthorized' });
  const u = new URL(url, 'http://x');
  const p = decodeURIComponent(u.pathname);
  if (p.startsWith('/v2/styles')) {
    const term = (u.searchParams.get('search') || p.replace(/^\/v2\/styles\/?/, '')).toLowerCase().trim();
    if (!term) { catalogCalls++; return send(200, ssStyles); }
    const exact = ssStyles.filter(s => [String(s.styleID), s.partNumber, `${s.brandName} ${s.styleName}`.toLowerCase()].includes(term));
    if (!u.searchParams.get('search')) return exact.length ? send(200, exact) : send(404, { errors: [{ field: 'Identifier', message: 'Not found' }] });
    const words = term.split(/\s+/);
    const hits = ssStyles.filter(s => words.every(w => `${s.brandName} ${s.styleName} ${s.title}`.toLowerCase().includes(w)));
    return hits.length ? send(200, hits) : send(404, { errors: [{ field: 'Identifier', message: 'Not found' }] });
  }
  if (p.startsWith('/v2/products')) {
    const st = ssStyles.find(s => String(s.styleID) === u.searchParams.get('styleid'));
    return st ? send(200, ssProducts(st)) : send(404, { errors: [{ field: 'Identifier', message: 'Not found' }] });
  }
  if (p.startsWith('/v2/orders') && req.method === 'POST') {
    let o; try { o = JSON.parse(body); } catch { return send(400, { code: '400', message: 'Bad Request.' }); }
    orders.push(o);
    if (mode.fail === '502') { mode.fail = null; return send(502, { message: 'Bad gateway' }); }
    if (mode.fail === 'refuse') { mode.fail = null; return send(400, { code: '400', message: 'Bad Request.', errors: [{ field: 'identifier', message: 'Out of stock' }] }); }
    if (mode.slow) return setTimeout(() => send(200, [{ orderNumber: String(55500000 + orders.length), total: '10.00' }]), mode.slow);
    if (!o.lines || !o.lines.length) return send(400, { code: '400', message: 'Bad Request.', errors: [{ field: 'lines', message: 'Required' }] });
    const total = o.lines.reduce((t, l) => t + l.qty * 2.95, 0);
    return send(200, [{ guid: 'g', orderNumber: String(55500000 + orders.length), poNumber: o.poNumber, warehouseAbbr: 'NV', orderStatus: o.testOrder ? 'Cancelled' : 'In Progress', total: total.toFixed(2), lines: o.lines }]);
  }
  send(404, { message: 'no route' });
}

http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.url.startsWith('/__mode')) { const u = new URL(req.url, 'http://x'); mode.fail = u.searchParams.get('fail'); mode.slow = Number(u.searchParams.get('slow') || 0); res.writeHead(200); return res.end('ok'); }
    if (req.url === '/__catalogcalls') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ n: catalogCalls })); }
    if (req.url === '/__orders') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(orders)); }
    if (req.url.startsWith('/SanMarWebService/')) {
      if (req.url.endsWith('?wsdl')) {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        const ns = req.url.includes('SanMarWebServicePort') ? 'http://webservice.integration.sanmar.com/' : 'http://impl.webservice.integration.sanmar.com/';
        return res.end(`<?xml version="1.0"?><definitions targetNamespace="${ns}" xmlns="http://schemas.xmlsoap.org/wsdl/"></definitions>`);
      }
      return sanmar(req.url, body, res);
    }
    if (req.url.startsWith('/v2/')) return ss(req, req.url, body, res);
    res.writeHead(404); res.end();
  });
}).listen(PORT, '127.0.0.1', () => console.log('mock suppliers on', PORT));
