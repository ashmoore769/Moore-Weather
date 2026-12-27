(() => {
  const button=document.getElementById('stationAlertsBtn'); if(!button || document.getElementById('alertTitle'))return;
  const label='Weather, solar and river alerts';
  button.setAttribute('aria-label',label);
  button.setAttribute('aria-haspopup','dialog');
  button.title=label;
  const dialog=document.createElement('dialog'); dialog.className='alert-dialog'; dialog.setAttribute('aria-labelledby','alertTitle');
  dialog.innerHTML=`
    <div class="alert-dialog-header">
      <h2 id="alertTitle">Weather, solar &amp; river alerts</h2>
      <button type="button" id="alertClose" aria-label="Close alerts" autofocus>Close</button>
    </div>
    <section id="alertOverview" data-state="checking" role="status" aria-atomic="true">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/>
        <path class="alert-mark-ok" d="m8 12 3 3 5-6"/><path class="alert-mark-warn" d="M12 7.7v5.2m0 3.1v.2"/>
        <path class="alert-mark-clock" d="M12 7v5l3 2"/></svg>
      <div><h3 id="activeAlertTitle">Checking status…</h3><ul id="activeAlertList"></ul></div>
    </section>
    <details class="system-health" id="systemHealth">
      <summary>System health <span id="systemHealthSummary">Checking…</span></summary>
      <ul id="systemHealthChecks"></ul><p class="health-time" id="systemHealthTime"></p>
    </details>
    <details id="savedHistory">
      <summary>Saved history <span id="historyState">Checking…</span></summary>
      <p id="historyAlertSummary">Checking saved readings…</p><ul id="historyFeedStatus"></ul>
    </details>
    <details id="alertPolicy">
      <summary>When notifications are sent</summary>
      <p><strong>Station.</strong> After more than 15 minutes without a fresh reading, then once when readings resume.</p>
      <p id="maintenanceAlertPolicy" hidden></p>
      <p id="solarAlertPolicy" hidden></p>
      <p><strong>Saved history.</strong> After 30 minutes without a ten-minute reading, 2 hours without an hourly reading, or by 9:30 am AEST if the daily record is missing. Reminders repeat <strong>every 15 minutes</strong> until collection resumes, followed by one recovery notice. Older gaps stay in Saved history.</p>
      <p><strong>Warwick river.</strong> At 0.50m below McCahon Bridge’s 7.00m gauge reference and again at the reference. Each warning resets when the river falls more than 1m below the reference.</p>
      <p class="alert-note">River alerts use recent BOM readings. They cannot confirm whether a road is open. Delivery depends on our server, your connection and notification settings.</p>
    </details>
    <section class="alert-device" aria-labelledby="alertsDeviceTitle">
      <h3 id="alertsDeviceTitle">Device notifications</h3>
      <p id="alertState" role="status">Checking this device…</p>
      <div class="alert-actions">
        <button type="button" class="alert-primary" id="alertEnable" hidden>Enable on this device</button>
        <button type="button" id="alertTest" hidden>Send test</button>
        <button type="button" id="alertDisable" hidden>Turn off</button>
      </div>
      <p id="alertInstallNote" class="alert-note" hidden>On iPhone, add Moore Weather to your Home Screen, open it from that icon and allow notifications.</p>
    </section>`;
  document.body.append(dialog);
  const $=id=>document.getElementById(id);
  let registration,subscription,config,busy=false,historyBusy=false,systemBusy=false;
  const supported=()=>window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const post=async(action,body)=>{
    const response=await fetch('/api/alerts/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
    if(response.status===401)throw Error('Sign in again to manage alerts.');
    const data=await response.json(); if(!response.ok)throw Error(data.error || 'Alerts are temporarily unavailable.'); return data;
  };
  const stamp=new Intl.DateTimeFormat('en-AU',{timeZone:'Australia/Brisbane',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  // Keep card-specific faults independent. A single recovered feed cannot
  // clear another warning, and the header never contains the diagnostic text.
  const cardFaults = new Map();
  let historyFault = null, systemFaults = null, starting = false, lastOverview = '';
  function paintOverview() {
    const issues = new Map(systemFaults);
    if (historyFault) issues.set('history',historyFault);
    for (const [id,message] of cardFaults) {
      const key = id === 'station-clock' ? 'live' : id;
      issues.set(key,message);
    }
    const state = issues.size ? 'warning' : starting || !systemFaults || historyFault === null ? 'checking' : 'ok';
    const signature = JSON.stringify([state,...issues]);
    if (lastOverview === signature) return;
    lastOverview = signature;
    button.classList.toggle('history-warning',state === 'warning');
    button.setAttribute('aria-label',state === 'warning' ? label + ', active alerts' : label);
    $('alertOverview').dataset.state = state;
    $('activeAlertTitle').textContent = {warning:'Needs attention',checking:'Checking status…',ok:'No active alerts'}[state];
    const rows = [], seen = new Set();
    for (const [id,message] of issues) {
      if (seen.has(message)) continue;
      seen.add(message);
      const item = document.createElement('li');
      item.dataset.source = id;
      item.textContent = message;
      rows.push(item);
    }
    $('activeAlertList').replaceChildren(...rows);
  }
  window.addEventListener('mw-fault',({detail}) => {
    if (!detail || typeof detail.id !== 'string' || !detail.id || typeof detail.message !== 'string') return;
    const message = detail.message.trim();
    if (message) cardFaults.set(detail.id,message);
    else cardFaults.delete(detail.id);
    paintOverview();
  });

  // Freshness of saved history has its own endpoint and timing. Older gaps,
  // background audits and routine maintenance stay in the expandable details.
  function activeChecks({status,checks}) {
    const faults = new Map();
    const {live,database,storage,clock,backups,retention} = checks;
    if (status === 'starting') return faults;
    if (live?.status === 'stale') faults.set('live','Station readings are delayed.');
    if (clock?.status === 'warning') faults.set('clock','Check the station clock.');
    if (database?.status === 'error') faults.set('database','The weather database is unavailable.');
    if (storage?.status === 'low') faults.set('storage','The server is running low on disk space.');
    if (storage?.status === 'unavailable') faults.set('storage','Free disk space could not be checked.');
    if (['error','failed'].includes(backups?.status)) {
      faults.set('backups','The latest backup failed.' + (Number.isFinite(Date.parse(backups.offsiteLastSuccess)) ?
        ' Last off-site copy ' + when(backups.offsiteLastSuccess) + '.' : ''));
    } else if (backups?.status === 'pending' && !backups.running) {
      faults.set('backups',backups.offsiteConfigured === false ? 'Off-site backups are not configured.' :
        'A recent backup has yet to be verified.');
    }
    if (retention?.status === 'error' || (retention?.status === 'pending' && !faults.has('backups'))) {
      faults.set('retention','Cleanup of older station readings is delayed.');
    } else if (retention?.status === 'waiting-for-backup' && !backups?.running && !faults.has('backups')) {
      faults.set('backups','Cleanup is waiting for a verified backup.');
    }
    return faults;
  }
  async function refreshHistory() {
    if(historyBusy)return;historyBusy=true;
    try {
      const response=await fetch('/api/alerts/history',{cache:'no-store',signal:AbortSignal.timeout(10000)});
      if(!response.ok)throw Error('History status unavailable. Open alerts or try again shortly.');
      const health=await response.json();
      if(typeof health.enabled!=='boolean' || typeof health.delayed!=='boolean' || !Array.isArray(health.feeds))throw Error('History status unavailable. Try again shortly.');
      const overdue = health.feeds.filter(feed => feed.delayed).map(feed => feed.label);
      historyFault = '';
      if (health.enabled && health.delayed) {
        historyFault = health.available === false ? 'Saved history is unavailable.' :
          overdue.length ? 'The ' + new Intl.ListFormat('en-AU').format(overdue) + ' records are overdue.' :
          'Saved history is overdue.';
      }
      $('historyState').textContent = !health.enabled ? 'Off' : health.delayed ? 'Delayed' :
        health.incomplete ? 'Older gaps' : health.checking ? 'Checking' : 'Up to date';
      $('historyAlertSummary').textContent=health.summary;
      $('historyFeedStatus').replaceChildren(...health.feeds.map(feed=>{
        const item=document.createElement('li');
        const time=Date.parse(feed.lastObservedAt);
        const parts=[Number.isFinite(time)?'last saved '+stamp.format(time)+' AEST':'no saved record'];
        if(feed.delayed)parts.push('needs attention');
        if(Number.isFinite(feed.missingIntervals) && feed.missingIntervals>0)parts.push(feed.missingIntervals+' missing interval'+(feed.missingIntervals===1?'':'s'));
        if(Number.isFinite(feed.unresolvedGaps) && feed.unresolvedGaps>0)parts.push(feed.unresolvedGaps+' unresolved gap'+(feed.unresolvedGaps===1?'':'s'));
        const first=Date.parse(feed.firstMissingAt),last=Date.parse(feed.lastMissingAt);
        if(Number.isFinite(first))parts.push('missing '+stamp.format(first)+(Number.isFinite(last)&&last!==first?' to '+stamp.format(last):'')+' AEST');
        if(feed.coverageChecked===false)parts.push('coverage check in progress');
        item.textContent=feed.label+': '+parts.join(' · ');
        return item;
      }));
    } catch {
      historyFault='Saved history status is unavailable.';
      $('historyState').textContent='Unavailable';
      $('historyAlertSummary').textContent=historyFault;
      $('historyFeedStatus').replaceChildren();
    } finally {historyBusy=false;paintOverview();}
  }
  const bytes = value => Number.isFinite(value) ? (value / (value >= 1073741824 ? 1073741824 : 1048576)).toFixed(1) + (value >= 1073741824 ? ' GB' : ' MB') : 'unknown';
  const when = value => Number.isFinite(Date.parse(value)) ? stamp.format(Date.parse(value)) + ' AEST' : 'not recorded';
  const healthStatus = value => ({ok:'Healthy',healthy:'Healthy',warning:'Needs attention',degraded:'Needs attention',error:'Unavailable',failed:'Failed',disabled:'Disabled',unknown:'Unknown',pending:'Pending',unavailable:'Unavailable',low:'Low free space',stale:'Stale',delayed:'Delayed',incomplete:'Older gaps remain',checking:'Checking coverage',starting:'Starting up','waiting-for-backup':'Waiting for verified backup','catching-up':'Clearing older readings'})[value] || 'Unknown';
  async function refreshSystemHealth() {
    if (systemBusy) return; systemBusy = true;
    try {
      const response = await fetch('/api/system-health', {cache:'no-store',signal:AbortSignal.timeout(10000)});
      if (!response.ok) throw Error('System health is unavailable. Try opening alerts again shortly.');
      const health = await response.json();
      if (!health.checks || typeof health.checks !== 'object' || Array.isArray(health.checks) ||
          !Object.keys(health.checks).length || typeof health.status !== 'string') throw Error('System health could not be read.');
      starting = health.status === 'starting';
      systemFaults = activeChecks(health);
      $('systemHealthSummary').textContent = healthStatus(health.status);
      const labels = {clock:'Station clock',storage:'Storage',backups:'Backups',retention:'Raw weather retention',history:'Saved history',historyGaps:'Saved history',database:'Weather database',live:'Station feed'};
      $('systemHealthChecks').replaceChildren(...Object.entries(health.checks).map(([name,check]) => {
        const item = document.createElement('li');
        if (!check || typeof check !== 'object') { item.textContent = (labels[name] || name) + ': Unknown'; return item; }
        const parts = [healthStatus(check.status)];
        if (check.summary) parts.push(String(check.summary));
        if (typeof check.error === 'string' && check.error !== check.summary) parts.push(check.error);
        if (name === 'storage') parts.push(bytes(check.freeBytes) + ' free', 'database ' + bytes(check.dbBytes));
        if (name === 'backups') {
          parts.push('last local copy ' + when(check.lastSuccess));
          parts.push(check.offsiteConfigured === true ? 'off-site copy ' + when(check.offsiteLastSuccess) : check.offsiteConfigured === false ? 'off-site copy not configured' : 'off-site status unknown');
        }
        if (name === 'retention') {
          if (Number.isFinite(check.days)) parts.push(check.days + '-day raw capture window');
          parts.push('last run ' + when(check.lastRun));
          if (Number.isFinite(check.deletedRecords) && check.deletedRecords > 0) parts.push(check.deletedRecords.toLocaleString('en-AU') + ' old raw records cleared');
        }
        if (name === 'database') parts.push('last saved ' + when(check.lastWrite));
        if (name === 'live') parts.push('observed ' + when(check.observedAt));
        if (name === 'clock') {
          if (check.status === 'ok' && Number.isFinite(check.accuracySeconds)) parts.push('within ' + check.accuracySeconds + 's of server time');
          else if (Number.isFinite(check.driftMinimumSeconds) && Number.isFinite(check.driftMaximumSeconds)) {
            parts.push('possible clock difference ' + check.driftMinimumSeconds.toFixed(1) + ' to ' + check.driftMaximumSeconds.toFixed(1) + 's');
          }
          if (check.lastVerifiedAt) parts.push('verified ' + when(check.lastVerifiedAt));
        }
        if (name === 'backups' && check.running) parts.push('backup in progress');
        const gaps = check.completeness || check;
        if (Number.isFinite(gaps.unresolvedGaps)) parts.push(gaps.unresolvedGaps + ' unresolved history gap' + (gaps.unresolvedGaps === 1 ? '' : 's'));
        if (gaps.checked === false) parts.push('history audit in progress');
        const title = document.createElement('strong');
        title.textContent = (labels[name] || name) + ': ' + parts.shift();
        item.append(title);
        if (parts.length) item.append(' ' + parts.join(' · '));
        return item;
      }));
      $('systemHealthTime').textContent = 'Checked ' + when(health.checkedAt) + (health.version ? ' · ' + String(health.version).slice(0,12) : '');
    } catch {
      systemFaults = new Map([['system','System health is unavailable.']]);
      $('systemHealthSummary').textContent = 'Unavailable';
      $('systemHealthChecks').replaceChildren();
      $('systemHealthTime').textContent = '';
    } finally { systemBusy = false; paintOverview(); }
  }
  const clockMinutes=value=>typeof value==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
    ? Number(value.slice(0,2))*60+Number(value.slice(3)) : null;
  const clockLabel=minutes=>String(Math.floor(minutes/60)%24).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0');
  function updateAlertPolicies() {
    const solar=config?.solar, maintenance=config?.maintenance;
    const solarReady=solar?.enabled===true && Number.isFinite(solar.marginW) && solar.marginW>0 &&
      Number.isFinite(solar.morningDwellMinutes) && solar.morningDwellMinutes>0 &&
      Number.isFinite(solar.eveningDwellMinutes) && solar.eveningDwellMinutes>0 && clockMinutes(solar.eveningStart)!==null;
    $('solarAlertPolicy').hidden=!solarReady;
    $('solarAlertPolicy').textContent=solarReady ? 'Solar sends one morning alert after generation covers the house for '+solar.morningDwellMinutes+
      ' min. After '+solar.eveningStart+' AEST, one grid alert follows '+solar.eveningDwellMinutes+
      ' min of imports on a solar-covered day. Both use a '+solar.marginW+' W margin.' : '';
    const end=clockMinutes(maintenance?.end), grace=maintenance?.graceMinutes;
    const maintenanceReady=maintenance?.enabled===true && clockMinutes(maintenance.start)!==null && end!==null &&
      Number.isInteger(grace) && grace>=0 && grace<=60;
    $('maintenanceAlertPolicy').hidden=!maintenanceReady;
    $('maintenanceAlertPolicy').textContent=maintenanceReady ? 'The modem pauses from '+maintenance.start+' to '+maintenance.end+
      ' AEST, with reconnection grace until '+clockLabel(end+grace)+'. Genuine outages still alert.' : '';
  }
  function controls() {
    $('alertEnable').hidden=!!subscription || !config?.enabled || !supported() || Notification.permission==='denied';
    $('alertTest').hidden=$('alertDisable').hidden=!subscription;
    $('alertInstallNote').hidden=$('alertEnable').hidden;
    for(const id of ['alertEnable','alertTest','alertDisable'])$(id).disabled=busy;
  }
  async function check() {
    $('alertState').textContent='Checking this device…';
    config=null; subscription=null; controls();updateAlertPolicies();
    try {
      const response=await fetch('/api/alerts/config',{cache:'no-store',signal:AbortSignal.timeout(10000)});
      if(!response.ok)throw Error('Sign in again or try again shortly.');
      config=await response.json();updateAlertPolicies();
      if(!config.enabled)throw Error('Alerts are temporarily unavailable.');
      if(!supported()) { $('alertState').textContent='This browser cannot receive push notifications. On iPhone, open the installed Home Screen app on iOS 16.4 or later.';controls();return; }
      registration=await navigator.serviceWorker.register('/sw.js',{scope:'/',updateViaCache:'none'});
      subscription=await registration.pushManager.getSubscription();
      if(subscription)await post('subscribe',subscription.toJSON());
      $('alertState').textContent=subscription ? 'Alerts are enabled on this device.' : Notification.permission==='denied' ? 'Notifications are blocked. Allow Moore Weather notifications in your device settings, then reopen this panel.' : 'Alerts are off on this device.';
    } catch(error) {$('alertState').textContent=error.message;}
    controls();
  }
  function refreshStatus() {
    if (document.hidden) return;
    refreshHistory();
    refreshSystemHealth();
  }
  function openAlerts() {
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    refreshStatus();
    check();
  }
  button.addEventListener('click',openAlerts);
  function fromNotification() {
    if (location.hash === '#historyStatus') {
      $('savedHistory').open = true;
      openAlerts();
    }
  }
  window.addEventListener('hashchange',fromNotification);
  document.addEventListener('visibilitychange',refreshStatus);
  setInterval(refreshStatus,60000);
  refreshStatus();
  fromNotification();
  // Refresh an existing notification worker on a normal page visit. Never ask
  // permission or subscribe a device without an explicit tap.
  if(supported() && Notification.permission==='granted') {
    navigator.serviceWorker.register('/sw.js',{scope:'/',updateViaCache:'none'}).catch(()=>{});
  }
  $('alertClose').addEventListener('click',()=>dialog.close());
  async function action(task) {
    if(busy)return;busy=true;controls();
    try {await task();} catch(error) {$('alertState').textContent=error.message;} finally {busy=false;controls();}
  }
  $('alertEnable').addEventListener('click',()=>{
    // Request permission directly in the tap handler (required on iPhone).
    const permission=Notification.requestPermission();
    action(async()=>{
      if(await permission!=='granted')throw Error('Notifications were not allowed. You can change this in device settings.');
      registration=await navigator.serviceWorker.ready;
      subscription=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:Uint8Array.from(atob(config.publicKey.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0))});
      try {await post('subscribe',subscription.toJSON());}
      catch(error) {await subscription.unsubscribe();subscription=null;throw error;}
      $('alertState').textContent='Alerts are enabled. Send a test to check delivery on this device.';
    });
  });
  $('alertTest').addEventListener('click',()=>action(async()=>{await post('test',subscription.toJSON());$('alertState').textContent='Test accepted for delivery. Check your notifications.';}));
  $('alertDisable').addEventListener('click',()=>action(async()=>{
    const current=subscription;
    await post('unsubscribe',current.toJSON());
    await current.unsubscribe();subscription=null;$('alertState').textContent='Alerts are off on this device.';
  }));
})();
