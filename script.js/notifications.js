/**
 * ╔══════════════════════════════════════════════════════════════════╗
 * ║          Sa3dni DZ — Unified Notification System                ║
 * ║   Works on: seeker-home, helper-home, offers, my-posts          ║
 * ║                                                                  ║
 * ║  HOW TO USE:                                                     ║
 * ║  1. Include this file AFTER your Supabase client is created      ║
 * ║     and AFTER your TRANSLATIONS / T() function is defined.       ║
 * ║  2. Make sure your page HTML has the required elements           ║
 * ║     (see "Required HTML" section below).                        ║
 * ║  3. Call  window.NotifSystem.init(authUserId)  once the user     ║
 * ║     session is confirmed.                                        ║
 * ║  4. Call  window.NotifSystem.destroy()  when navigating away     ║
 * ║     (optional – handles cleanup automatically).                  ║
 * ╚══════════════════════════════════════════════════════════════════╝
 *
 * Required HTML elements (copy into every page's navbar):
 * ──────────────────────────────────────────────────────
 * <div style="position:relative;" id="notifWrapper">
 *   <button class="icon-btn" id="notifBell"
 *           onclick="window.NotifSystem.toggle()" aria-label="Notifications"
 *           style="position:relative;">
 *     🔔
 *     <span id="notifBadge"
 *           style="display:none;position:absolute;top:-5px;right:-5px;
 *                  background:#EF4444;color:#fff;border-radius:50%;
 *                  font-size:10px;padding:2px 5px;font-weight:700;
 *                  min-width:18px;text-align:center;line-height:14px;
 *                  border:2px solid white;">0</span>
 *   </button>
 *   <div class="notif-dropdown" id="notifDropdown"
 *        style="display:none;position:absolute;top:calc(100% + 8px);
 *               background:#fff;border:1px solid #E5E7EB;border-radius:12px;
 *               min-width:320px;max-height:440px;overflow-y:auto;
 *               z-index:300;box-shadow:0 8px 24px rgba(0,0,0,.12);">
 *     <div class="notif-header"
 *          style="padding:12px 16px;border-bottom:1px solid #F1F5F9;
 *                 font-weight:700;font-size:13px;display:flex;
 *                 justify-content:space-between;align-items:center;
 *                 position:sticky;top:0;background:#fff;">
 *       <span data-notif-title>🔔 الإشعارات</span>
 *       <span style="font-size:11px;color:#F59E0B;cursor:pointer;font-weight:700;"
 *             onclick="window.NotifSystem.markAllRead()">✓ تحديد الكل مقروء</span>
 *     </div>
 *     <div id="notifList"></div>
 *   </div>
 * </div>
 *
 * Optional: Live banner (only on seeker-home / helper-home):
 * ──────────────────────────────────────────────────────────
 * <div id="liveBanner" class="live-banner" onclick="window.NotifSystem.handleBannerClick()" style="display:none;">
 *   <span id="liveBannerIcon"></span>
 *   <div>
 *     <div id="liveBannerTitle"></div>
 *     <div id="liveBannerSub"></div>
 *   </div>
 * </div>
 */

;(function () {
    'use strict';
  
    /* ─────────────────────────────────────────────
       INTERNAL STATE
    ───────────────────────────────────────────── */
    let _db           = null;   // Supabase client — set on init
    let _userId       = null;   // auth user id (UUID)
    let _channel      = null;   // realtime subscription
    let _allNotifs    = [];     // cached notifications
    let _senderCache  = {};     // profileId / authId → {name, avatar}
  
    // Banner queue
    let _bannerQueue     = [];
    let _bannerShowing   = false;
    let _bannerTimeout   = null;
    let _bannerNavTarget = '#';
  
    /* ─────────────────────────────────────────────
       HELPERS
    ───────────────────────────────────────────── */
    function _T(key) {
      // Reuse the page's own T() helper if present, otherwise fall back.
      if (typeof T === 'function') return T(key) || key;
      return key;
    }
  
    function _escHTML(v) {
      return String(v ?? '').replace(
        /[&<>"']/g,
        c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;' }[c])
      );
    }
  
    function _timeAgo(d) {
      const mins = Math.floor((Date.now() - new Date(d)) / 60000);
      const lang = (typeof currentLang !== 'undefined') ? currentLang : 'ar';
      if (mins < 1)    return lang === 'ar' ? 'الآن'   : lang === 'fr' ? 'maintenant' : 'just now';
      if (mins < 60)   return lang === 'ar' ? `${mins} د` : lang === 'fr' ? `${mins} min` : `${mins}m`;
      const hrs = Math.floor(mins / 60);
      if (hrs < 24)    return lang === 'ar' ? `${hrs} س` : lang === 'fr' ? `${hrs} h`   : `${hrs}h`;
      const days = Math.floor(hrs / 24);
      return lang === 'ar' ? `${days} ي` : lang === 'fr' ? `${days} j` : `${days}d`;
    }
  
    /**
     * Derive a canonical type string from a notification row.
     * Handles both explicit `type` column values and legacy message-text detection.
     *
     * Returned values:
     *   'offer'    – helper sent an offer on a seeker's post
     *   'accepted' – seeker accepted an offer
     *   'rejected' – seeker rejected an offer
     *   'message'  – direct/chat message
     *   'request'  – new help request posted
     *   'system'   – everything else
     */
    function _getType(n) {
      const t = (n.type || '').toLowerCase();
      if (t === 'offer' || t === 'accepted' || t === 'rejected' ||
          t === 'message' || t === 'request' || t === 'new_request') {
        return t === 'new_request' ? 'request' : t;
      }
      // Legacy: detect from message text
      const msg = String(n.message || '').toLowerCase();
      if (msg.includes('عرض') || msg.includes('offer')    || msg.includes('offre'))    return 'offer';
      if (msg.includes('قبل') || msg.includes('accepted') || msg.includes('accepté'))  return 'accepted';
      if (msg.includes('رفض') || msg.includes('rejected') || msg.includes('refusé'))   return 'rejected';
      if (msg.includes('رسالة') || msg.includes('message'))                            return 'message';
      if (msg.includes('طلب') || msg.includes('request') || msg.includes('demande'))   return 'request';
      return 'system';
    }
  
    function _getIcon(type) {
      const map = {
        offer: '📩', accepted: '✅', rejected: '❌',
        message: '💬', request: '🆕', system: '📢'
      };
      return map[type] || '🔔';
    }
  
    /**
     * Resolve a navigation target for a notification click.
     * Returns a URL string.
     */
    function _navTarget(n) {
      const type   = _getType(n);
      const postId = n.post_id || null;
  
      if (type === 'message') return 'messages.html';
  
      // For offer / accepted / rejected: go to the relevant post in offers.html
      if (['offer', 'accepted', 'rejected'].includes(type)) {
        if (postId && postId !== 'null') return `offers.html?request=${encodeURIComponent(postId)}`;
        return 'offers.html';
      }
  
      // For request / system: go to my-posts or offers depending on page role
      if (postId && postId !== 'null') return `offers.html?request=${encodeURIComponent(postId)}`;
      return 'offers.html';
    }
  
    /* ─────────────────────────────────────────────
       SENDER PROFILE RESOLUTION (with dual-key cache)
    ───────────────────────────────────────────── */
    async function _getSenderProfile(authUserId) {
      if (!authUserId) return { name: _T('seeker_unknown') || 'مستخدم', avatar: '', profileId: '' };
      if (_senderCache[authUserId]) return _senderCache[authUserId];
  
      let data = null;
      // Try by auth_user_id first
      const { data: byAuth } = await _db
        .from('profiles')
        .select('id,full_name,email,avatar_url,auth_user_id')
        .eq('auth_user_id', authUserId)
        .maybeSingle();
      if (byAuth) {
        data = byAuth;
      } else {
        // Fallback: seeker_id might be a profile.id
        const { data: byId } = await _db
          .from('profiles')
          .select('id,full_name,email,avatar_url,auth_user_id')
          .eq('id', authUserId)
          .maybeSingle();
        if (byId) data = byId;
      }
  
      const name = (data?.full_name || '').trim() ||
                   (data?.email ? data.email.split('@')[0] : '') ||
                   (_T('seeker_unknown') || 'مستخدم');
      const result = {
        name,
        avatar: data?.avatar_url || '',
        profileId: data?.id || '',
        authUserId: data?.auth_user_id || authUserId
      };
      _senderCache[authUserId] = result;
      if (data?.auth_user_id && data.auth_user_id !== authUserId) {
        _senderCache[data.auth_user_id] = result;
      }
      return result;
    }
  
    /**
     * Batch-load sender profiles for an array of notifications.
     * Mutates each notification with _senderName / _senderAvatar.
     */
    async function _enrichSenders(notifs) {
      const senderIds = [...new Set(notifs.map(n => n.sender_id).filter(Boolean))];
      if (!senderIds.length) return notifs;
  
      const { data: profiles } = await _db
        .from('profiles')
        .select('auth_user_id,full_name,email,avatar_url')
        .in('auth_user_id', senderIds);
  
      (profiles || []).forEach(p => {
        const name = (p.full_name || '').trim() ||
                     (p.email ? p.email.split('@')[0] : '') ||
                     (_T('seeker_unknown') || 'مستخدم');
        _senderCache[p.auth_user_id] = { name, avatar: p.avatar_url || '', profileId: '' };
      });
  
      return notifs.map(n => ({
        ...n,
        _senderName:   _senderCache[n.sender_id]?.name   || (_T('seeker_unknown') || 'مستخدم'),
        _senderAvatar: _senderCache[n.sender_id]?.avatar  || ''
      }));
    }
  
    /* ─────────────────────────────────────────────
       RENDER
    ───────────────────────────────────────────── */
    function _render() {
      const badge  = document.getElementById('notifBadge');
      const listEl = document.getElementById('notifList');
      if (!badge || !listEl) return;
  
      const unread = _allNotifs.filter(n => !n.is_read).length;
      badge.style.display = unread > 0 ? 'inline' : 'none';
      badge.textContent   = unread > 9 ? '9+' : String(unread);
  
      if (!_allNotifs.length) {
        listEl.innerHTML = `
          <div style="padding:32px 16px;text-align:center;color:#9CA3AF;font-size:13px;">
            <div style="font-size:28px;margin-bottom:8px;opacity:.4;">🔔</div>
            <div>${_T('no_notifs') || 'لا إشعارات'}</div>
          </div>`;
        return;
      }
  
      listEl.innerHTML = _allNotifs.map(n => {
        const type  = _getType(n);
        const icon  = _getIcon(type);
        const msg   = (n.message || '').replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
        const unreadClass  = n.is_read ? '' : ' unread';
        const flashClass   = n._isNew  ? ' notif-new-flash' : '';
        const borderStyle  = n.is_read
          ? ''
          : `border-inline-start:3px solid #F59E0B;background:#FFFDE7;`;
  
        return `
          <div class="notif-item${unreadClass}${flashClass}"
               style="padding:12px 16px;border-bottom:1px solid #F9FAFB;
                      cursor:pointer;display:flex;gap:10px;align-items:flex-start;
                      transition:background .15s;${borderStyle}"
               onmouseover="this.style.background='#FFFBEB'"
               onmouseout="this.style.background='${n.is_read ? '' : '#FFFDE7'}'"
               onclick="window.NotifSystem.open('${_escHTML(String(n.id))}','${_escHTML(String(n.post_id||''))}')">
            <div style="font-size:18px;flex-shrink:0;margin-top:2px;">${icon}</div>
            <div style="flex:1;min-width:0;">
              <div style="font-size:13px;color:#1F2937;font-weight:500;line-height:1.4;">${msg}</div>
              <div style="font-size:11px;color:#9CA3AF;margin-top:3px;">${_timeAgo(n.created_at)}</div>
            </div>
            ${!n.is_read ? '<div style="width:8px;height:8px;border-radius:50%;background:#F59E0B;flex-shrink:0;margin-top:6px;"></div>' : ''}
          </div>`;
      }).join('');
    }
  
    /* ─────────────────────────────────────────────
       PUBLIC API
    ───────────────────────────────────────────── */
  
    /** Toggle the dropdown open/closed */
    function toggle() {
      const dropdown = document.getElementById('notifDropdown');
      if (!dropdown) return;
      const isOpen = dropdown.style.display === 'block';
      dropdown.style.display = isOpen ? 'none' : 'block';
    }
  
    /** Open (click) a notification: mark read + navigate */
    async function open(notifId, postId) {
      const n = _allNotifs.find(x => String(x.id) === String(notifId));
  
      // Mark read in DB (skip local-only placeholders)
      if (n && !n._local) {
        await _db.from('notifications').update({ is_read: true }).eq('id', notifId);
      }
  
      // Update local state
      _allNotifs = _allNotifs.map(x =>
        String(x.id) === String(notifId) ? { ...x, is_read: true, _isNew: false } : x
      );
      _render();
  
      // Close dropdown
      const dropdown = document.getElementById('notifDropdown');
      if (dropdown) dropdown.style.display = 'none';
  
      // Navigate
      const target = n ? _navTarget(n) : (
        postId && postId !== 'null' && postId !== ''
          ? `offers.html?request=${encodeURIComponent(postId)}`
          : 'offers.html'
      );
      window.location.href = target;
    }
  
    /** Mark all notifications as read */
    async function markAllRead() {
      if (!_userId) return;
      await _db.from('notifications')
        .update({ is_read: true })
        .eq('recipient_id', _userId)
        .eq('is_read', false);
      _allNotifs = _allNotifs.map(n => ({ ...n, is_read: true, _isNew: false }));
      _render();
    }
  
    /* ─────────────────────────────────────────────
       LIVE BANNER (seeker-home / helper-home)
    ───────────────────────────────────────────── */
    function _showBanner(icon, title, sub, type, navTarget) {
      _bannerQueue.push({ icon, title, sub, type, navTarget });
      if (!_bannerShowing) _processNextBanner();
    }
  
    function _processNextBanner() {
      if (!_bannerQueue.length) { _bannerShowing = false; return; }
      _bannerShowing = true;
      const { icon, title, sub, type, navTarget } = _bannerQueue.shift();
      _bannerNavTarget = navTarget || '#';
  
      const iconEl  = document.getElementById('liveBannerIcon');
      const titleEl = document.getElementById('liveBannerTitle');
      const subEl   = document.getElementById('liveBannerSub');
      const banner  = document.getElementById('liveBanner');
  
      if (!banner) { _bannerShowing = false; return; }
  
      if (iconEl)  iconEl.textContent  = icon;
      if (titleEl) titleEl.textContent = title;
      if (subEl)   subEl.textContent   = sub;
  
      banner.style.display = 'flex';
      banner.className = 'live-banner show' + (type ? ' type-' + type : '');
  
      clearTimeout(_bannerTimeout);
      _bannerTimeout = setTimeout(() => _hideBanner(), 5000);
    }
  
    function _hideBanner() {
      const banner = document.getElementById('liveBanner');
      if (banner) banner.classList.remove('show');
      clearTimeout(_bannerTimeout);
      setTimeout(() => { _bannerShowing = false; _processNextBanner(); }, 400);
    }
  
    function handleBannerClick() {
      _hideBanner();
      if (_bannerNavTarget && _bannerNavTarget !== '#') {
        window.location.href = _bannerNavTarget;
      }
    }
  
    /* ─────────────────────────────────────────────
       REALTIME SUBSCRIPTION
    ───────────────────────────────────────────── */
    function _startRealtime(userId) {
      // Remove any old channel
      if (_channel) {
        try { _db.removeChannel(_channel); } catch (_) {}
        _channel = null;
      }
  
      _channel = _db.channel('notif-unified-' + userId)
        .on(
          'postgres_changes',
          { event: 'INSERT', schema: 'public', table: 'notifications', filter: `recipient_id=eq.${userId}` },
          async payload => {
            if (!payload.new) return;
            let n = { ...payload.new, _isNew: true };
  
            // Resolve sender name for the new notif
            if (n.sender_id && !_senderCache[n.sender_id]) {
              const sp = await _getSenderProfile(n.sender_id);
              n._senderName   = sp.name;
              n._senderAvatar = sp.avatar;
            } else {
              n._senderName   = _senderCache[n.sender_id]?.name   || (_T('seeker_unknown') || 'مستخدم');
              n._senderAvatar = _senderCache[n.sender_id]?.avatar  || '';
            }
  
            _allNotifs = [n, ..._allNotifs];
            _render();
  
            // Bell shake animation
            const bell = document.getElementById('notifBell');
            if (bell) {
              bell.classList.remove('has-new');
              void bell.offsetWidth; // reflow to restart animation
              bell.classList.add('has-new');
              setTimeout(() => bell.classList.remove('has-new'), 1000);
            }
  
            // Live banner (only if banner DOM exists)
            const type   = _getType(n);
            const icon   = _getIcon(type);
            const target = _navTarget(n);
            let bannerTitle = _T('banner_new_offer')   || 'عرض جديد';
            if (type === 'accepted') bannerTitle = _T('banner_accepted')     || '✅ تم القبول';
            else if (type === 'rejected') bannerTitle = _T('banner_rejected') || '❌ تم الرفض';
            else if (type === 'message') bannerTitle  = _T('banner_new_message') || 'رسالة جديدة';
            else if (type === 'request') bannerTitle  = _T('banner_new_post')    || 'طلب جديد';
  
            const shortMsg = String(n.message || '').replace(/\*\*/g, '').slice(0, 80);
            _showBanner(icon, bannerTitle, shortMsg, type, target);
          }
        )
        .on(
          'postgres_changes',
          { event: 'UPDATE', schema: 'public', table: 'notifications', filter: `recipient_id=eq.${userId}` },
          payload => {
            if (!payload.new) return;
            _allNotifs = _allNotifs.map(n =>
              String(n.id) === String(payload.new.id) ? { ...n, ...payload.new } : n
            );
            _render();
          }
        )
        .subscribe(status => {
          if (status === 'SUBSCRIBED') {
            console.log('✅ [NotifSystem] Realtime subscribed for user', userId);
          }
        });
    }
  
    /* ─────────────────────────────────────────────
       INIT & DESTROY
    ───────────────────────────────────────────── */
  
    /**
     * Initialize the notification system.
     *
     * @param {string} authUserId  – Supabase auth user UUID
     * @param {object} [options]
     * @param {object} [options.supabaseClient]  – override db (defaults to global `db`)
     */
    async function init(authUserId, options = {}) {
      _userId = authUserId;
  
      // Resolve the Supabase client
      _db = options.supabaseClient ||
            (typeof db !== 'undefined' ? db : null);
  
      if (!_db) {
        console.error('[NotifSystem] No Supabase client found. Pass it as options.supabaseClient or name it `db` globally.');
        return;
      }
      if (!_userId) {
        console.error('[NotifSystem] authUserId is required.');
        return;
      }
  
      // Load initial notifications from DB
      const { data, error } = await _db
        .from('notifications')
        .select('id,recipient_id,sender_id,post_id,type,message,is_read,created_at')
        .eq('recipient_id', _userId)
        .order('created_at', { ascending: false })
        .limit(50);
  
      if (error) {
        console.error('[NotifSystem] Load error:', error.message);
        return;
      }
  
      const raw = (data || []).map(n => ({ ...n, _isNew: false }));
      _allNotifs = await _enrichSenders(raw);
      _render();
  
      // Start realtime subscription
      _startRealtime(_userId);
  
      // Close dropdown when clicking outside
      document.addEventListener('click', _outsideClickHandler);
  
      console.log(`✅ [NotifSystem] Initialized — ${_allNotifs.length} notifications loaded.`);
    }
  
    function _outsideClickHandler(e) {
      const wrapper  = document.getElementById('notifWrapper');
      const dropdown = document.getElementById('notifDropdown');
      if (!wrapper || !dropdown) return;
      if (!wrapper.contains(e.target)) {
        dropdown.style.display = 'none';
      }
    }
  
    /** Clean up channels and event listeners */
    function destroy() {
      if (_channel) {
        try { _db.removeChannel(_channel); } catch (_) {}
        _channel = null;
      }
      document.removeEventListener('click', _outsideClickHandler);
      _allNotifs = [];
      _userId    = null;
      console.log('[NotifSystem] Destroyed.');
    }
  
    /* ─────────────────────────────────────────────
       EXPOSE PUBLIC API
    ───────────────────────────────────────────── */
    window.NotifSystem = {
      init,
      destroy,
      toggle,
      open,
      markAllRead,
      handleBannerClick,
      /** Direct access to the notifications array (read-only use only) */
      get notifications() { return _allNotifs; },
      /** Expose sender cache so page scripts can reuse it */
      get senderCache() { return _senderCache; },
      /** Force a re-render (call after external state changes) */
      render: _render,
      /** Show a live banner manually */
      showBanner: _showBanner,
      /** Utility: resolve sender profile (uses cache) */
      getSenderProfile: _getSenderProfile
    };
  
  })();
  