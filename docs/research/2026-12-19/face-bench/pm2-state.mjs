// Reads `pm2 jlist` on stdin and prints only non-secret fields: the raw jlist
// carries each process's environment, which may hold relay keys.
let s = '';
process.stdin.on('data', (d) => { s += d; }).on('end', () => {
  for (const p of JSON.parse(s)) {
    console.log(JSON.stringify({
      name: p.name, status: p.pm2_env.status, restart_time: p.pm2_env.restart_time,
      unstable_restarts: p.pm2_env.unstable_restarts, pm_uptime: new Date(p.pm2_env.pm_uptime).toISOString(),
      memMB: Math.round(p.monit.memory / 1048576), cpu: p.monit.cpu,
    }));
  }
});
