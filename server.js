const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
};

function proxyZtPool(req, res, dateNum) {
  // dateNum: YYYYMMDD
  const url = `http://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=500&sort=fbt:asc&date=${dateNum}`;

  const options = {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Referer': 'http://quote.eastmoney.com/',
    }
  };

  http.get(url, options, (proxyRes) => {
    let body = '';
    proxyRes.on('data', chunk => body += chunk);
    proxyRes.on('end', () => {
      try {
        const data = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(data));
      } catch (e) {
        res.writeHead(502);
        res.end(JSON.stringify({ error: 'Parse error: ' + e.message }));
      }
    });
  }).on('error', (e) => {
    res.writeHead(502);
    res.end(JSON.stringify({ error: 'Upstream error: ' + e.message }));
  });
}

function proxyKline(req, res, code, limit) {
  const prefix = (String(code).startsWith('6') || String(code).startsWith('9')) ? 'sh' : 'sz';
  const datalen = limit || 300;
  // 新浪财经 K线 API（前复权）
  const url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${prefix}${code}&scale=240&datalen=${datalen}`;

  const options = {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Referer': 'https://finance.sina.com.cn/',
    }
  };

  https.get(url, options, (proxyRes) => {
    let body = '';
    proxyRes.on('data', chunk => body += chunk);
    proxyRes.on('end', () => {
      try {
        const raw = JSON.parse(body);
        if (!Array.isArray(raw) || raw.length === 0) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ klines: [] }));
          return;
        }
        // 新浪格式: [{day,open,high,low,close,volume}, ...] → "date,open,close,high,low,volume"
        const klines = raw.map(item =>
          `${item.day},${item.open},${item.close},${item.high},${item.low},${item.volume}`
        );
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ klines }));
      } catch (e) {
        res.writeHead(502);
        res.end(JSON.stringify({ error: 'Parse error: ' + e.message }));
      }
    });
  }).on('error', (e) => {
    res.writeHead(502);
    res.end(JSON.stringify({ error: 'Upstream error: ' + e.message }));
  });
}

function proxyStockList(req, res, minMktCap, maxMktCap) {
  // 新浪财经 A股列表 API（含市值），东方财富 API 不可达时切换
  // minMktCap, maxMktCap 单位：亿，可选过滤
  const PAGE_SIZE = 100;
  const MAX_CONCURRENT = 20;
  const MAX_PAGES = 60;
  const FIN_PAGE_SIZE = 500;
  const FIN_CONCURRENT = 15;

  // —— 通用 JSON 抓取 ——
  function fetchJSON(url) {
    return new Promise((resolve, reject) => {
      const mod = url.startsWith('https') ? https : http;
      mod.get(url, { rejectUnauthorized: false, headers: { 'User-Agent': 'Mozilla/5.0' } }, (resp) => {
        let body = '';
        resp.on('data', chunk => body += chunk);
        resp.on('end', () => {
          try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
        });
      }).on('error', reject);
    });
  }

  // —— 新浪：股票列表 ——
  function fetchStockPage(page) {
    const url = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=${page}&num=${PAGE_SIZE}&sort=symbol&asc=1&node=hs_a`;
    return new Promise((resolve, reject) => {
      https.get(url, { rejectUnauthorized: false, headers: { 'User-Agent': 'Mozilla/5.0' } }, (proxyRes) => {
        let body = '';
        proxyRes.on('data', chunk => body += chunk);
        proxyRes.on('end', () => {
          try {
            const data = JSON.parse(body);
            resolve(Array.isArray(data) ? data : []);
          } catch (e) { reject(e); }
        });
      }).on('error', reject);
    });
  }

  async function fetchAllStocks() {
    const allPages = [];
    for (let start = 1; start <= MAX_PAGES; start += MAX_CONCURRENT) {
      const batch = [];
      for (let p = start; p < start + MAX_CONCURRENT && p <= MAX_PAGES; p++) {
        batch.push(fetchStockPage(p));
      }
      const results = await Promise.allSettled(batch);
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value.length > 0) allPages.push(r.value);
      }
    }
    return allPages.flat();
  }

  // —— 东方财富：财务数据 ——
  async function fetchFinancialMap(reportDate, column) {
    const baseUrl = `https://datacenter.eastmoney.com/securities/api/data/v1/get?reportName=RPT_DMSK_FN_INCOME&columns=SECURITY_CODE,${column}&filter=(REPORT_DATE='${reportDate}')&pageSize=${FIN_PAGE_SIZE}&source=HSF10&client=PC`;
    try {
      const firstResp = await fetchJSON(`${baseUrl}&pageNumber=1`);
      if (!firstResp || !firstResp.success || !firstResp.result) return {};
      const totalPages = firstResp.result.pages;
      const allData = [...firstResp.result.data];

      for (let start = 2; start <= totalPages; start += FIN_CONCURRENT) {
        const batch = [];
        for (let p = start; p < start + FIN_CONCURRENT && p <= totalPages; p++) {
          batch.push(fetchJSON(`${baseUrl}&pageNumber=${p}`));
        }
        const results = await Promise.allSettled(batch);
        for (const r of results) {
          if (r.status === 'fulfilled' && r.value && r.value.success && r.value.result) {
            allData.push(...r.value.result.data);
          }
        }
      }

      const map = {};
      for (const item of allData) {
        if (item[column] != null) {
          map[item.SECURITY_CODE] = parseFloat((item[column] / 1e8).toFixed(4)); // 元→亿
        }
      }
      return map;
    } catch (e) {
      return {};
    }
  }

  // —— 主流程 ——
  (async () => {
    try {
      // 并行抓取：股票列表 + 三期营收 + 两期净利润
      const [rawStocks, rev2025, rev2026Q1, rev2025Q1, np2026Q1, np2025Q1] = await Promise.all([
        fetchAllStocks(),
        fetchFinancialMap('2025-12-31', 'TOTAL_OPERATE_INCOME'),
        fetchFinancialMap('2026-03-31', 'TOTAL_OPERATE_INCOME'),
        fetchFinancialMap('2025-03-31', 'TOTAL_OPERATE_INCOME'),
        fetchFinancialMap('2026-03-31', 'PARENT_NETPROFIT'),
        fetchFinancialMap('2025-03-31', 'PARENT_NETPROFIT'),
      ]);

      let stocks = rawStocks.map(item => ({
        code: item.code,
        name: item.name,
        price: item.trade != null ? parseFloat(item.trade) : null,
        mktCap: item.mktcap != null ? parseFloat((item.mktcap / 10000).toFixed(2)) : null,  // 万元→亿
        revenue2025: rev2025[item.code] || null,      // 25年总营收(亿)
        revenue2026Q1: rev2026Q1[item.code] || null,   // 26年Q1营收(亿)
        revenue2025Q1: rev2025Q1[item.code] || null,   // 25年Q1营收(亿)
        netProfit2026Q1: np2026Q1[item.code] || null,  // 26年Q1净利润(亿)
        netProfit2025Q1: np2025Q1[item.code] || null,  // 25年Q1净利润(亿)
      }));

      if (maxMktCap != null || minMktCap != null) {
        stocks = stocks.filter(s => {
          if (s.mktCap == null) return false;
          if (minMktCap != null && s.mktCap < minMktCap) return false;
          if (maxMktCap != null && s.mktCap > maxMktCap) return false;
          return true;
        });
      }

      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ stocks, total: stocks.length }));
    } catch (e) {
      res.writeHead(502);
      res.end(JSON.stringify({ error: 'Upstream error: ' + e.message }));
    }
  })();
}

function serveStatic(req, res) {
  let filePath = req.url === '/' ? '/index.html' : req.url;
  filePath = path.join(__dirname, filePath);

  const ext = path.extname(filePath).toLowerCase();
  if (!MIME[ext]) { res.writeHead(404); res.end('Not found'); return; }

  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[ext] });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const klineMatch = req.url.match(/^\/api\/kline\/(\d+)/);
  if (klineMatch) {
    // 解析 ?limit=N 参数
    const limitMatch = req.url.match(/limit=(\d+)/);
    const limit = limitMatch ? parseInt(limitMatch[1]) : null;
    return proxyKline(req, res, klineMatch[1], limit);
  }

  const stockMatch = req.url.match(/^\/api\/stocks/);
  if (stockMatch) {
    const minMatch = req.url.match(/minMktCap=([\d.]+)/);
    const maxMatch = req.url.match(/maxMktCap=([\d.]+)/);
    const minMktCap = minMatch ? parseFloat(minMatch[1]) : null;
    const maxMktCap = maxMatch ? parseFloat(maxMatch[1]) : null;
    return proxyStockList(req, res, minMktCap, maxMktCap);
  }

  const ztMatch = req.url.match(/^\/api\/ztpool\/(\d{8})/);
  if (ztMatch) return proxyZtPool(req, res, ztMatch[1]);

  serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
