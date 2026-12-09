import http from 'node:http';

const page = (title, body, script = '') =>
  `<!doctype html><html><head><title>${title}</title></head><body>${body}<script>${script}</script></body></html>`;

let flakyCounter = 0;

const routes = {
  '/health': (_req, res) => res.end('ok'),
  '/shop': (_req, res) =>
    res.end(
      page(
        'Shop',
        `<h1>Shop</h1>
         <ul><li><button class="add">Add to cart</button> Apple</li>
             <li><button class="add">Add to cart</button> Pear</li></ul>
         <button data-testid="checkout" disabled>Checkout</button>
         <div id="cart-count">0</div>
         <a href="/login">Sign in</a>`,
      ),
    ),
  '/overlay': (_req, res) =>
    res.end(
      page(
        'Overlay',
        `<button id="go">Continue</button>
         <div id="cookie" style="position:fixed;inset:0;background:rgba(0,0,0,.5)">Accept cookies<button>Accept</button></div>`,
      ),
    ),
  '/hidden': (_req, res) =>
    res.end(page('Hidden', `<button id="save" style="display:none">Save</button><p>Settings</p>`)),
  '/profile': (_req, res) =>
    res.end(
      page(
        'Profile',
        `<h1>Profile</h1><div id="name">Loading…</div>`,
        `fetch('/api/user').then(r => r.json()).then(u => { document.querySelector('#name').textContent = u.name; })
           .catch(() => { document.querySelector('#name').textContent = 'Error loading user'; });`,
      ),
    ),
  '/api/user': (_req, res) => {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'database unavailable' }));
  },
  '/api/orders': (_req, res) => {
    res.statusCode = 404;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'not found' }));
  },
  '/dashboard': (req, res) => {
    if (!String(req.headers.cookie || '').includes('session=')) {
      res.statusCode = 302;
      res.setHeader('location', '/login?next=/dashboard');
      return res.end();
    }
    res.end(page('Dashboard', '<h1>Welcome back</h1>'));
  },
  '/login': (_req, res) =>
    res.end(page('Sign in', `<h1>Sign in</h1><input name="user"><input name="pass" type="password"><button>Log in</button>`)),
  '/api/me': (req, res) => {
    res.statusCode = String(req.headers.cookie || '').includes('session=') ? 200 : 401;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(res.statusCode === 200 ? { name: 'Ann' } : { error: 'unauthorized' }));
  },
  '/account': (_req, res) =>
    res.end(
      page(
        'Account',
        `<h1>Account</h1><div id="who"></div>`,
        `fetch('/api/me').then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
           .then(u => { document.querySelector('#who').textContent = 'Hi ' + u.name; })`,
      ),
    ),
  '/crash': (_req, res) =>
    res.end(
      page(
        'Crash',
        `<h1>Widgets</h1><div id="list"></div>`,
        `const data = undefined; document.querySelector('#list').textContent = data.items.join(',');`,
      ),
    ),
  '/slow': async (_req, res) => {
    await new Promise((r) => setTimeout(r, 8000));
    res.end(page('Slow', 'finally'));
  },
  '/slow-api-page': (_req, res) =>
    res.end(
      page(
        'Reports',
        `<h1>Reports</h1><div id="report">Generating…</div>`,
        `fetch('/api/slow-report').then(r => r.text()).then(t => { document.querySelector('#report').textContent = t; })`,
      ),
    ),
  '/api/slow-report': async (_req, res) => {
    await new Promise((r) => setTimeout(r, 8000));
    res.end('Done');
  },
  '/form': (_req, res) =>
    res.end(
      page(
        'Form',
        `<label>Email <input id="email" readonly value="x@y.z"></label>
         <label>Country <select id="country"><option>Lithuania</option><option>Latvia</option></select></label>
         <div id="note">Not an input</div>
         <input type="file" id="upload">`,
      ),
    ),
  '/list': (_req, res) =>
    res.end(page('List', `<ul>${['a', 'b', 'c'].map((x) => `<li class="row">${x}</li>`).join('')}</ul>`)),
  '/frame': (_req, res) =>
    res.end(page('Frame host', `<iframe id="pay" srcdoc="<button>Pay now</button>"></iframe>`)),
  '/dialog': (_req, res) =>
    res.end(page('Dialog', `<button id="del" onclick="if(confirm('Sure?')) this.textContent='Deleted'">Delete</button>`)),
  '/flaky': (_req, res) => {
    flakyCounter += 1;
    const ready = flakyCounter % 2 === 0;
    res.end(page('Flaky', `<div id="state">${ready ? 'Ready' : 'Booting'}</div>`));
  },
  '/redirect-loop': (_req, res) => {
    res.statusCode = 302;
    res.setHeader('location', '/redirect-loop');
    res.end();
  },
  '/animated': (_req, res) =>
    res.end(
      page(
        'Animated',
        `<style>@keyframes s{from{transform:translateX(0)}to{transform:translateX(300px)}} #m{animation:s .2s infinite alternate}</style><button id="m">Moving</button>`,
      ),
    ),
  '/popup': (_req, res) =>
    res.end(page('Popup', `<a href="/shop" target="_blank" id="open">Open shop</a>`)),
  '/detach': (_req, res) =>
    res.end(
      page(
        'Detach',
        `<div id="box"><button id="btn">Click</button></div>`,
        `setInterval(() => { const b = document.querySelector('#box'); b.innerHTML = '<button id="btn">Click</button>'; }, 30);`,
      ),
    ),
  '/console': (_req, res) =>
    res.end(
      page(
        'Console',
        `<div id="total">—</div>`,
        `console.error('Failed to compute total: price is NaN'); document.querySelector('#total').textContent = 'NaN';`,
      ),
    ),
  '/join': (_req, res) =>
    res.end(
      page(
        'Join',
        `<form id="join"><label>Email <input name="email" type="email"></label>
         <button type="submit">Join</button></form><div id="msg" role="alert" hidden></div>`,
        `document.getElementById('join').addEventListener('submit', async (e) => {
           e.preventDefault();
           const r = await fetch('/api/join', { method: 'POST', body: new FormData(e.target).get('email') });
           if (r.ok) { location.href = '/welcome'; return; }
           const m = document.getElementById('msg'); m.hidden = false; m.textContent = 'Something went wrong.';
         });`,
      ),
    ),
  '/api/join': (_req, res) => {
    res.statusCode = 422;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'email_taken' }));
  },
  '/pricing-cors': (_req, res) =>
    res.end(
      page(
        'Pricing',
        `<p>Pro: <strong data-testid="price">Loading</strong></p>`,
        `fetch('http://localhost:4331/api/pricing').then((r) => r.json())
           .then((d) => { document.querySelector('[data-testid=price]').textContent = d.monthly; })
           .catch(() => { document.querySelector('[data-testid=price]').textContent = 'Prices unavailable'; });`,
      ),
    ),
  '/api/pricing': (_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ monthly: '$19/mo' }));
  },
  '/checkout': (_req, res) =>
    res.end(
      page(
        'Checkout',
        `<button id="continue">Continue to payment</button><div id="toast" hidden></div>`,
        `document.getElementById('continue').addEventListener('click', async () => {
           const r = await fetch('/api/checkout', { method: 'POST' });
           if (r.ok) { location.href = '/checkout/payment'; return; }
           const t = document.getElementById('toast'); t.hidden = false; t.textContent = 'Your cart changed.';
         });`,
      ),
    ),
  '/api/checkout': (_req, res) => {
    res.statusCode = 409;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'cart_changed' }));
  },
  '/docs': (_req, res) =>
    res.end(
      page(
        'Docs',
        `<button id="help">Open help</button>`,
        `document.getElementById('help').addEventListener('click', () => window.open('/help-popup', '_blank'));`,
      ),
    ),
  '/help-popup': (_req, res) =>
    res.end(page('Keyboard shortcuts', '<h1>Keyboard shortcuts</h1>', 'window.close();')),
  '/reports': (_req, res) =>
    res.end(
      page(
        'Reports',
        `<table><tr><td id="velocity">…</td></tr></table>
         <iframe title="Burndown" src="/embed/burndown"></iframe>`,
        `fetch('/api/reports').then((r) => r.json())
           .then((d) => { document.getElementById('velocity').textContent = d.velocity; });`,
      ),
    ),
  '/api/reports': async (_req, res) => {
    await new Promise((r) => setTimeout(r, 4000));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ velocity: '42' }));
  },
  '/embed/burndown': (_req, res) =>
    res.end(page('Burndown', '<label>Sprint name <input name="sprint"></label>')),
  '/project': (_req, res) =>
    res.end(
      page(
        'Project',
        `<h1>Project</h1><button id="delete">Delete project</button>`,
        `document.getElementById('delete').addEventListener('click', async () => {
           const r = await fetch('/api/projects/1', { method: 'DELETE' });
           if (r.ok) location.href = '/projects';
         });`,
      ),
    ),
  '/api/projects/1': (_req, res) => {
    res.statusCode = 403;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'requires role admin' }));
  },
  '/board': (_req, res) => {
    res.statusCode = 302;
    res.setHeader('location', '/login?reason=expired');
    res.end();
  },
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const handler = routes[url.pathname];
    if (!handler) {
      res.statusCode = 404;
      return res.end(page('Not found', '<h1>404 Not Found</h1>'));
    }
    if (!res.getHeader('content-type')) res.setHeader('content-type', 'text/html; charset=utf-8');
    await handler(req, res);
  })
  .listen(4331, '127.0.0.1');
