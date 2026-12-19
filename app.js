const KEYS = {
      faculty: 'fac_pass_faculty_v1',
      records: 'fac_pass_records_v1',
      session: 'fac_pass_session_v1',
      registered: 'fac_pass_registered_v1'
    };
    const ADMIN_CREDS = { id: 'admin', pass: 'admin123' };
    const ALL_MODES = ['reg', 'log', 'adm'];

    // Update these for your campus
    const CAMPUS_GEOFENCE = { lat: 22.7196, lng: 75.8577, radiusMeters: 150 };
    const GRACE_MINUTES = 10;
    const MIN_DURATION_MIN = 15;

    // days: 1=Mon ... 6=Sat (0=Sun). Use empId:'*' for fallback slots.
    const TIMETABLE_SLOTS = [
      { empId: '*', days: [1, 2, 3, 4, 5, 6], start: '08:30', end: '17:30', room: '' }
    ];

    let modeIndex = 0;
    let qrScanner = null;
    let activeReaderId = null;
    let scannedEntry = null;
    let scannedExit = null;
    let pendingEntryISO = null;
    let pendingExitISO = null;
    let pendingEntryGeo = null;
    let pendingExitGeo = null;
    let activeFacultyCache = null;

    const readStore = (k, fallback) => {
      try { return JSON.parse(localStorage.getItem(k)) ?? fallback; }
      catch { return fallback; }
    };
    const writeStore = (k, v) => localStorage.setItem(k, JSON.stringify(v));

    let authToken = sessionStorage.getItem('fac_pass_auth_token') || '';
    let backendRecords = [];

    async function api(path, options = {}) {
      const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
      if (authToken) headers.Authorization = `Bearer ${authToken}`;
      const response = await fetch(path, { ...options, headers });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Request failed');
      return data;
    }

    const isFacultyRegistered = () => {
      if (localStorage.getItem(KEYS.registered) === '1') return true;
      const list = readStore(KEYS.faculty, []);
      return Array.isArray(list) && list.length > 0;
    };
    const getAvailableModes = () => ALL_MODES;

    const getSession = () => {
      try { return JSON.parse(sessionStorage.getItem(KEYS.session)); }
      catch { return null; }
    };
    const setSession = (s) => sessionStorage.setItem(KEYS.session, JSON.stringify(s));
    const clearSession = () => sessionStorage.removeItem(KEYS.session);

    const fmtTime = (iso) => {
      if (!iso) return '-';
      const d = new Date(iso);
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    };
    const fmtDate = (iso) => {
      if (!iso) return '-';
      return new Date(iso).toLocaleDateString('en-CA');
    };
    const esc = (s = '') => String(s).replace(/[&<>"']/g, m => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[m]));

    function toMinutes(hhmm) {
      const [h, m] = hhmm.split(':').map(Number);
      return h * 60 + m;
    }

    function checkTimetableSlot(empId, room, dateObj = new Date()) {
      const day = dateObj.getDay();
      const mins = dateObj.getHours() * 60 + dateObj.getMinutes();

      const empSlots = TIMETABLE_SLOTS.filter(s => s.empId.toLowerCase() === String(empId).toLowerCase());
      const pool = empSlots.length ? empSlots : TIMETABLE_SLOTS.filter(s => s.empId === '*');
      const daySlots = pool.filter(s => s.days.includes(day));

      if (!daySlots.length) {
        return { ok: false, reason: 'No timetable slot today' };
      }

      const matched = daySlots.find(s =>
        mins >= toMinutes(s.start) - GRACE_MINUTES &&
        mins <= toMinutes(s.end) + GRACE_MINUTES &&
        (!s.room || !room || s.room.toLowerCase() === room.toLowerCase())
      );

      if (!matched) {
        return { ok: false, reason: 'Outside scheduled slot/room' };
      }
      return { ok: true, reason: `Slot ${matched.start}-${matched.end}` };
    }

    function haversineMeters(lat1, lon1, lat2, lon2) {
      const R = 6371000;
      const toRad = d => (d * Math.PI) / 180;
      const dLat = toRad(lat2 - lat1);
      const dLon = toRad(lon2 - lon1);
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
      return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    function getGeoCheck() {
      return new Promise((resolve) => {
        if (!navigator.geolocation) {
          return resolve({ ok: false, distance: null, reason: 'GPS unsupported' });
        }
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            const dist = Math.round(
              haversineMeters(
                pos.coords.latitude,
                pos.coords.longitude,
                CAMPUS_GEOFENCE.lat,
                CAMPUS_GEOFENCE.lng
              )
            );
            const ok = dist <= CAMPUS_GEOFENCE.radiusMeters;
            resolve({
              ok,
              distance: dist,
              reason: ok ? `Inside (${dist}m)` : `Outside geo-fence (${dist}m)`
            });
          },
          (err) => {
            resolve({
              ok: false,
              distance: null,
              reason: err?.code === 1 ? 'GPS permission denied' : 'GPS unavailable'
            });
          },
          { enableHighAccuracy: true, timeout: 7000, maximumAge: 10000 }
        );
      });
    }

    function applyRegistrationLock() {
      const locked = false;
      const carousel = document.getElementById('portalCarousel');
      const track = document.getElementById('optTrack');
      const dots = document.getElementById('dots');
      const arrows = carousel.querySelectorAll('.arrow');

      arrows.forEach(a => a.classList.toggle('hidden', locked));
      carousel.classList.toggle('single', locked);
      track.classList.toggle('single', locked);
      dots.classList.toggle('hidden', locked);

      track.querySelectorAll('.opt-btn').forEach(btn => {
        btn.classList.toggle('hidden', locked && btn.dataset.mode !== 'log');
      });

      if (locked) showForm('log');
    }

    function renderDots() {
      const modes = getAvailableModes();
      const dots = document.getElementById('dots');
      if (modes.length <= 1) {
        dots.innerHTML = '';
        return;
      }
      dots.innerHTML = modes.map((m, i) =>
        `<button type="button" class="dot ${i === modeIndex ? 'active' : ''}" onclick="showForm('${m}')" aria-label="Tab ${i + 1}"></button>`
      ).join('');
    }

    function showForm(mode) {
      const modes = getAvailableModes();
      const targetMode = modes.includes(mode) ? mode : modes[0];
      modeIndex = Math.max(0, modes.indexOf(targetMode));

      document.querySelectorAll('#optTrack .opt-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.mode === targetMode);
      });
      document.getElementById('fReg').classList.toggle('hidden', targetMode !== 'reg');
      document.getElementById('fLog').classList.toggle('hidden', targetMode !== 'log');
      document.getElementById('fAdm').classList.toggle('hidden', targetMode !== 'adm');
      document.getElementById('m1').textContent = '';
      renderDots();
    }

    function prevSlide() {
      const modes = getAvailableModes();
      if (modes.length <= 1) return;
      modeIndex = (modeIndex - 1 + modes.length) % modes.length;
      showForm(modes[modeIndex]);
    }
    function nextSlide() {
      const modes = getAvailableModes();
      if (modes.length <= 1) return;
      modeIndex = (modeIndex + 1) % modes.length;
      showForm(modes[modeIndex]);
    }

    async function stopCam() {
      const btnIds = ['scanEntryBtn', 'scanExitBtn'];
      btnIds.forEach(id => {
        const b = document.getElementById(id);
        if (b && b.dataset.scanning === '1') {
          b.dataset.scanning = '0';
          b.textContent = id === 'scanEntryBtn' ? 'Scan QR Code â–£' : 'Scan Exit QR â–£';
        }
      });
      if (qrScanner) {
        try {
          if (qrScanner.isScanning) await qrScanner.stop();
          await qrScanner.clear();
        } catch (_) {}
        qrScanner = null;
        activeReaderId = null;
      }
    }

    function profileHTML(fac) {
      return `
        <div class="row"><span>Emp-ID</span><strong>${esc(fac.id)}</strong></div>
        <div class="row"><span>Name</span><strong>${esc(fac.name)}</strong></div>
        <div class="row"><span>Phone</span><strong>${esc(fac.phone)}</strong></div>
        <div class="row"><span>Subject</span><strong>${esc(fac.subject)}</strong></div>
      `;
    }

    function getActiveFaculty() {
      const sess = getSession();
      if (!sess || sess.role !== 'faculty') return null;
      if (activeFacultyCache?.id === sess.id) return activeFacultyCache;
      const list = readStore(KEYS.faculty, []);
      return list.find(f => f.id === sess.id) || activeFacultyCache;
    }

    async function go(screenId) {
      await stopCam();
      document.querySelectorAll('.screen').forEach(s => s.classList.add('hidden'));
      document.getElementById(screenId).classList.remove('hidden');

      const shell = document.getElementById('appShell');
      shell.classList.toggle('wide', screenId === 's9');

      const sess = getSession();
      document.getElementById('logoutBtn').classList.toggle('hidden', !sess);

      if (screenId === 's1') applyRegistrationLock();

      const fac = getActiveFaculty();
      if (fac) {
        document.getElementById('profileEntry').innerHTML = profileHTML(fac);
        document.getElementById('profileExit').innerHTML = profileHTML(fac);
      }

      if (screenId === 's2') document.getElementById('m2').textContent = '';
      if (screenId === 's6') document.getElementById('m6').textContent = '';
    }

    function parseQRText(text) {
      try {
        const obj = JSON.parse(text);
        if (obj && typeof obj === 'object') {
          return obj.room || obj.code || obj.location || text;
        }
      } catch (_) {}
      return text.trim();
    }

    async function toggleCam(readerId, kind, btnId) {
      const btn = document.getElementById(btnId);
      const msgEl = kind === 'entry' ? document.getElementById('m2') : document.getElementById('m6');
      msgEl.textContent = '';

      if (qrScanner && activeReaderId === readerId && btn.dataset.scanning === '1') {
        await stopCam();
        return;
      }

      await stopCam();

      if (typeof Html5Qrcode === 'undefined') {
        msgEl.style.color = '#b91c1c';
        msgEl.textContent = 'QR scanner library load nahi hui. Internet check karein.';
        return;
      }

      try {
        qrScanner = new Html5Qrcode(readerId);
        activeReaderId = readerId;
        btn.dataset.scanning = '1';
        btn.textContent = 'Stop Camera âœ•';

        await qrScanner.start(
          { facingMode: 'environment' },
          { fps: 10, qrbox: { width: 220, height: 220 } },
          async (decodedText) => {
            const payload = parseQRText(decodedText);
            const now = new Date();
            const nowISO = now.toISOString();
            await stopCam();

            const fac = getActiveFaculty();
            const slotCheck = fac ? checkTimetableSlot(fac.id, payload, now) : { ok: false, reason: 'No faculty' };
            const geo = await getGeoCheck();

            if (kind === 'entry') {
              scannedEntry = { raw: decodedText, room: payload, scannedAt: nowISO, slotCheck, geo };
              document.getElementById('detEntry').innerHTML = `
                ${fac ? profileHTML(fac) : ''}
                <div class="row"><span>QR / Room</span><strong>${esc(payload)}</strong></div>
                <div class="row"><span>Scanned At</span><strong>${fmtTime(nowISO)}</strong></div>
              `;
              const box = document.getElementById('entryChecks');
              const warnings = [];
              if (!slotCheck.ok) warnings.push(slotCheck.reason);
              if (!geo.ok) warnings.push(geo.reason);
              box.classList.toggle('ok', warnings.length === 0);
              box.textContent = warnings.length
                ? `Flagged warning: ${warnings.join(' â€¢ ')}`
                : `Checks passed: ${slotCheck.reason} â€¢ ${geo.reason}`;
              go('s3');
            } else {
              scannedExit = { raw: decodedText, room: payload, scannedAt: nowISO, slotCheck, geo };
              const recs = readStore(KEYS.records, []);
              const sess = getSession() || {};
              const openRec = recs.find(r => r.id === sess.openRecordId && !r.exitISO)
                || recs.find(r => fac && r.empId === fac.id && !r.exitISO);

              const warnings = [];
              if (openRec && openRec.room && openRec.room !== payload) {
                warnings.push(`Room mismatch (Entry: ${openRec.room})`);
              }
              if (openRec && openRec.entryISO) {
                const diffMin = Math.round((now - new Date(openRec.entryISO)) / 60000);
                if (diffMin < MIN_DURATION_MIN) warnings.push(`Short duration (${diffMin}m < ${MIN_DURATION_MIN}m)`);
              }
              if (!geo.ok) warnings.push(geo.reason);

              document.getElementById('detExit').innerHTML = `
                ${fac ? profileHTML(fac) : ''}
                <div class="row"><span>Exit QR / Room</span><strong>${esc(payload)}</strong></div>
                <div class="row"><span>Scanned At</span><strong>${fmtTime(nowISO)}</strong></div>
              `;
              const box = document.getElementById('exitChecks');
              box.classList.toggle('ok', warnings.length === 0);
              box.textContent = warnings.length
                ? `Flagged warning: ${warnings.join(' â€¢ ')}`
                : `Checks passed: Room matched â€¢ ${geo.reason}`;
              go('s7');
            }
          },
          () => {}
        );
      } catch (err) {
        btn.dataset.scanning = '0';
        btn.textContent = kind === 'entry' ? 'Scan QR Code â–£' : 'Scan Exit QR â–£';
        msgEl.style.color = '#b91c1c';
        msgEl.textContent = 'Camera access nahi mila: ' + (err?.message || 'Permission deny hui.');
      }
    }

    async function prepareEntryConfirm() {
      pendingEntryISO = new Date().toISOString();
      document.getElementById('entryTimeShow').textContent = `${fmtDate(pendingEntryISO)} â€¢ ${fmtTime(pendingEntryISO)}`;
      document.getElementById('entryGeoShow').textContent = 'Checking...';
      go('s4');
      pendingEntryGeo = await getGeoCheck();
      document.getElementById('entryGeoShow').textContent = pendingEntryGeo.reason;
    }

    async function saveEntry() {
      const fac = getActiveFaculty();
      if (!fac) return go('s1');

      const entryISO = pendingEntryISO || new Date().toISOString();
      const entryDate = new Date(entryISO);
      const room = scannedEntry?.room || 'MANUAL-ENTRY';
      const slotCheck = checkTimetableSlot(fac.id, room, entryDate);
      const geo = pendingEntryGeo || scannedEntry?.geo || { ok: false, reason: 'GPS not captured' };

      const flags = [];
      if (!scannedEntry) flags.push('Manual entry without QR');
      if (!slotCheck.ok) flags.push(slotCheck.reason);
      if (!geo.ok) flags.push(geo.reason);

      let newRec;
      try {
        newRec = await api('/api/attendance/entry', {
          method: 'POST',
          body: JSON.stringify({
            empId: fac.id,
            room,
            entryISO,
            slotFlags: flags
          })
        });
      } catch (err) {
        document.getElementById('entryGeoShow').textContent = err.message;
        return;
      }

      const sess = getSession() || { role: 'faculty', id: fac.id };
      sess.openRecordId = newRec.id;
      setSession(sess);

      pendingEntryISO = null;
      pendingEntryGeo = null;
      document.getElementById('m5').textContent = flags.length
        ? `Entry saved as Flagged (${flags.join(', ')}). Exit QR scan karein.`
        : `Entry saved (${room} at ${fmtTime(entryISO)}). Lecture end hone par Exit QR scan karein.`;
      go('s5');
    }

    async function prepareExitConfirm() {
      pendingExitISO = new Date().toISOString();
      document.getElementById('exitTimeShow').textContent = `${fmtDate(pendingExitISO)} â€¢ ${fmtTime(pendingExitISO)}`;
      document.getElementById('exitGeoShow').textContent = 'Checking...';
      go('s8');
      pendingExitGeo = await getGeoCheck();
      document.getElementById('exitGeoShow').textContent = pendingExitGeo.reason;
    }

    async function saveExit() {
      const fac = getActiveFaculty();
      if (!fac) return go('s1');

      const exitISO = pendingExitISO || new Date().toISOString();
      const exitDate = new Date(exitISO);
      const exitRoom = scannedExit?.room || 'MANUAL-EXIT';
      const geo = pendingExitGeo || scannedExit?.geo || { ok: false, reason: 'GPS not captured' };

      const exitFlags = [];
      if (!scannedExit) exitFlags.push('Manual exit without QR');
      if (!geo.ok) exitFlags.push(geo.reason);

      try {
        await api('/api/attendance/exit', {
          method: 'POST',
          body: JSON.stringify({ empId: fac.id, room: exitRoom, exitISO, exitFlags })
        });
      } catch (err) {
        document.getElementById('exitGeoShow').textContent = err.message;
        return;
      }

      const sess = getSession() || {};
      sess.openRecordId = null;
      setSession(sess);
      pendingExitISO = null;
      pendingExitGeo = null;
      scannedEntry = null;
      scannedExit = null;

      showRecords();
    }

    function getVisibleRecords() {
      const sess = getSession();
      const all = backendRecords.length ? backendRecords : readStore(KEYS.records, []);
      if (sess?.role === 'admin') return all;
      if (sess?.role === 'faculty') return all.filter(r => r.empId === sess.id);
      return [];
    }

    function badgeHTML(status) {
      if (status === 'Completed') return '<span class="badge badge-ok">Completed</span>';
      if (status === 'Active') return '<span class="badge badge-active">Active</span>';
      return `<span class="badge badge-warn">${esc(status || 'Flagged')}</span>`;
    }

    function renderRecordsTable() {
      const allRows = getVisibleRecords();
      const filterVal = document.getElementById('statusFilter').value;
      const flaggedCount = allRows.filter(r => r.status === 'Flagged' || (r.flags && r.flags.length)).length;

      const flagBadge = document.getElementById('flagSummary');
      flagBadge.textContent = `Flagged: ${flaggedCount}`;
      flagBadge.className = `badge ${flaggedCount ? 'badge-warn' : 'badge-ok'}`;

      const rows = filterVal === 'ALL'
        ? allRows
        : allRows.filter(r => r.status === filterVal);

      const tbody = document.getElementById('recBody');
      if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="9">Koi attendance record nahi mila.</td></tr>';
      } else {
        tbody.innerHTML = rows.map(r => `
          <tr>
            <td>${esc(r.date)}</td>
            <td>${esc(r.empId)}</td>
            <td>${esc(r.name)}</td>
            <td>${esc(r.subject)}</td>
            <td>${esc(r.room)}</td>
            <td>${fmtTime(r.entryISO)}</td>
            <td>${fmtTime(r.exitISO)}</td>
            <td>${badgeHTML(r.status)}</td>
            <td>${esc((r.flags && r.flags.length) ? r.flags.join(' | ') : '-')}</td>
          </tr>
        `).join('');
      }
      document.getElementById('m9').textContent = `Showing ${rows.length} of ${allRows.length} records`;
    }

    async function showRecords() {
      const sess = getSession();
      document.getElementById('recTitle').textContent =
        sess?.role === 'admin' ? 'All Attendance Records (Admin)' : 'My Attendance Records';
      document.getElementById('statusFilter').value = 'ALL';
      try {
        const data = await api('/api/attendance');
        backendRecords = data.records || [];
        renderRecordsTable();
        await go('s9');
      } catch (err) {
        document.getElementById('m9').textContent = err.message;
        await go('s9');
      }
    }

    function backFromRecords() {
      const sess = getSession();
      if (sess?.role === 'admin') return go('s1');
      if (sess?.openRecordId) return go('s5');
      return go('s2');
    }

    function exportCSV() {
      const rows = getVisibleRecords();
      const headers = ['Date', 'Emp-ID', 'Name', 'Subject', 'Room/QR', 'Entry', 'Exit', 'Status', 'Flags'];
      const lines = [headers.join(',')];
      rows.forEach(r => {
        const vals = [
          r.date, r.empId, r.name, r.subject, r.room,
          fmtTime(r.entryISO), fmtTime(r.exitISO), r.status,
          (r.flags || []).join(' | ')
        ].map(v => `"${String(v ?? '').replace(/"/g, '""')}"`);
        lines.push(vals.join(','));
      });
      const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `faculty-attendance-${fmtDate(new Date().toISOString())}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    }

    async function logout() {
      await stopCam();
      try { await api('/api/logout', { method: 'POST', body: '{}' }); } catch (_) {}
      authToken = '';
      sessionStorage.removeItem('fac_pass_auth_token');
      clearSession();
      scannedEntry = null;
      scannedExit = null;
      pendingEntryISO = null;
      pendingExitISO = null;
      pendingEntryGeo = null;
      pendingExitGeo = null;
      applyRegistrationLock();
      go('s1');
    }

    document.getElementById('fReg').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = document.getElementById('rId').value.trim();
      const name = document.getElementById('rName').value.trim();
      const phone = document.getElementById('rPhone').value.trim();
      const subject = document.getElementById('rSub').value.trim();
      const pass = document.getElementById('rPass').value;
      const msg = document.getElementById('m1');
      try {
        const data = await api('/api/register', {
          method: 'POST',
          body: JSON.stringify({ id, name, phone, subject, pass })
        });
        authToken = data.token;
        sessionStorage.setItem('fac_pass_auth_token', authToken);
        activeFacultyCache = data.faculty;
        setSession({ role: 'faculty', id, openRecordId: null });
        e.target.reset();
        applyRegistrationLock();
        go('s2');
      } catch (err) {
        msg.style.color = '#b91c1c';
        msg.textContent = err.message;
      }
    });

    document.getElementById('fLog').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = document.getElementById('lId').value.trim();
      const pass = document.getElementById('lPass').value;
      const msg = document.getElementById('m1');
      try {
        const data = await api('/api/login', {
          method: 'POST',
          body: JSON.stringify({ id, pass })
        });
        authToken = data.token;
        sessionStorage.setItem('fac_pass_auth_token', authToken);
        activeFacultyCache = data.faculty;
        setSession({ role: 'faculty', id: data.faculty.id, openRecordId: data.openRecordId || null });
        e.target.reset();
        go(data.openRecordId ? 's5' : 's2');
      } catch (err) {
        msg.style.color = '#b91c1c';
        msg.textContent = err.message;
      }
    });

    document.getElementById('fAdm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = document.getElementById('aId').value.trim();
      const pass = document.getElementById('aPass').value;
      const msg = document.getElementById('m1');
      try {
        const data = await api('/api/admin/login', {
          method: 'POST',
          body: JSON.stringify({ id, pass })
        });
        authToken = data.token;
        sessionStorage.setItem('fac_pass_auth_token', authToken);
        setSession({ role: 'admin', id: ADMIN_CREDS.id });
        e.target.reset();
        showRecords();
      } catch (err) {
        msg.style.color = '#b91c1c';
        msg.textContent = err.message;
      }
    });

    // Initial boot
    applyRegistrationLock();
    (async () => {
      const bootSess = getSession();
      if (authToken) {
        try {
          const data = await api('/api/session');
          activeFacultyCache = data.faculty || null;
          setSession({
            role: data.role,
            id: data.faculty?.id || data.id,
            openRecordId: data.openRecordId || null
          });
          if (data.role === 'admin') return showRecords();
          if (data.role === 'faculty') return go(data.openRecordId ? 's5' : 's2');
        } catch (_) {
          authToken = '';
          sessionStorage.removeItem('fac_pass_auth_token');
          clearSession();
        }
      }
      if (bootSess?.role === 'admin') return showRecords();
      go('s1');
    })();
