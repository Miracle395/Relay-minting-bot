module.exports = (req, res) => {
  const html = [
    '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<body style="font-family:monospace;padding:16px;background:#111;color:#eee">',
    '<h3>IPs seen across 12 parallel calls</h3><pre id="o">running...</pre>',
    '<script>',
    'var N=12,o=document.getElementById("o"),a=[];',
    'for(var i=0;i<N;i++){a.push(fetch("/ip?hold=900&n="+i).then(function(r){return r.json()}).catch(function(e){return{error:String(e)}}));}',
    'Promise.all(a).then(function(rs){var c={};rs.forEach(function(r){var k=r.ip||"error";c[k]=(c[k]||0)+1;});',
    'o.textContent=JSON.stringify(c,null,2)+"\\n"+Object.keys(c).length+" distinct from "+N+" parallel calls";});',
    '</script></body>',
  ].join('\n');
  res.statusCode = 200;
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(html);
};
