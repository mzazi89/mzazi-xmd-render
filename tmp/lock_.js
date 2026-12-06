{
  // ── lock_ : lock the current chat ──────────────────────────────────────────
  // In a group the lock is WhatsApp's own "admins only" mode, flipped through
  // groupSettingUpdate so it is real and reversible. In a private chat there is
  // no such switch, so the lock is a recorded state only — it prints a panel
  // and persists the flag; it never touches the other person's device.
  if (!isPaid && !isOwner) {
    return mzazireply.plain(
      '🔒 *ACCESS DENIED*\n\n' +
        '*lock_* is reserved for Premium users and the Owner.\n\n' +
        'Contact the owner to upgrade your plan.'
    );
  }

  // Render's free plan has no disk, so the flag lives in Postgres and falls
  // back to memory when the database is unreachable.
  const _kv = (() => {
    try { return require('./lib/kv'); } catch (e) { return null; }
  })();
  const _mem = (global.__mzaziChatLocks = global.__mzaziChatLocks || new Map());
  const _lockKey = 'chatlock:' + sender;

  const _loadLock = async () => {
    try {
      if (_kv && _kv.enabled()) {
        const raw = await _kv.get(_lockKey);
        return raw ? JSON.parse(raw) : null;
      }
    } catch (e) {}
    return _mem.get(_lockKey) || null;
  };
  const _saveLock = async (val) => {
    try {
      if (_kv && _kv.enabled()) {
        if (val) await _kv.set(_lockKey, JSON.stringify(val));
        else await _kv.del(_lockKey);
        return;
      }
    } catch (e) {}
    if (val) _mem.set(_lockKey, val);
    else _mem.delete(_lockKey);
  };

  const _arg = String((args && args[0]) || '').trim().toLowerCase();
  const _kind = isGroup ? 'GROUP' : 'PRIVATE CHAT';
  const _who = String(senderNumber || sender || '').split('@')[0].split(':')[0] || 'unknown';
  const _now = new Date().toLocaleString('en-GB', { timeZone: 'Africa/Nairobi' });
  const _id = String(sender || '').split('@')[0];
  const _state = await _loadLock();

  const _ON = ['', 'on', 'lock', '1', 'true', 'yes', 'start'];
  const _OFF = ['off', 'unlock', 'open', '0', 'false', 'no', 'stop'];

  // .lock_ status — report without changing anything
  if (['status', 'info', 'state'].indexOf(_arg) !== -1) {
    if (!_state) {
      return mzazireply.plain(
        '🔓 *CHAT UNLOCKED*\n\n' +
          'State : UNLOCKED\n' +
          'Chat  : ' + _kind + '\n\n' +
          'Nothing is locked here.\n' +
          'Lock with ' + prefix + 'lock_'
      );
    }
    return mzazireply.plain(
      '🔐 *CHAT LOCKED*\n\n' +
        'State : LOCKED\n' +
        'Chat  : ' + _kind + '\n' +
        'Since : ' + (_state.at || '—') + '\n' +
        'By    : ' + (_state.by || '—') + '\n\n' +
        'Unlock with ' + prefix + 'lock_ off'
    );
  }

  const _wantOff = _OFF.indexOf(_arg) !== -1;
  if (!_wantOff && _ON.indexOf(_arg) === -1) {
    return mzazireply.plain(
      '🔒 *LOCK*\n\n' +
        'Usage: ' + prefix + 'lock_\n' +
        '       ' + prefix + 'lock_ off\n' +
        '       ' + prefix + 'lock_ status\n\n' +
        'In a group the lock sets WhatsApp to admins-only.'
    );
  }

  // Real effect, group only, and only for someone who may change group mode.
  const _notes = [];
  if (!isGroup) {
    _notes.push('private chats have no server-side lock — state saved only');
  } else {
    if (!(isOwner || isAdmin)) {
      _notes.push('only a group admin can change group mode — state saved only');
    } else if (!isBotAdmin) {
      _notes.push('bot is not a group admin — state saved only');
    } else {
      try {
        await mzazi.groupSettingUpdate(sender, _wantOff ? 'not_announcement' : 'announcement');
        _notes.push(_wantOff ? 'group mode: everyone can send' : 'group mode: admins only');
      } catch (e) {
        _notes.push('group mode change failed: ' + (e.message || e));
      }
    }
  }

  if (_wantOff) {
    await _saveLock(null);
    return mzazireply.plain(
      '🔓 *CHAT UNLOCKED*\n\n' +
        '┃ Chat : ' + _kind + '\n' +
        '┃ By   : ' + _who + '\n' +
        '┃ Time : ' + _now + '\n' +
        (_notes.length ? '\n⚠ ' + _notes.join('\n⚠ ') + '\n' : '') +
        '\n⚡ *MZAZI XMD* · Mzazi Tech Inc'
    );
  }

  await _saveLock({ by: _who, at: _now, chat: _kind, id: _id });

  return mzazireply.plain(
    '╭━━━━〔 🔒 CHAT LOCKED 〕━━━━╮\n' +
      '┃\n' +
      '┃ 🔐 STATE : LOCKED\n' +
      '┃ 💬 CHAT  : ' + _kind + '\n' +
      '┃ 👤 BY    : ' + _who + '\n' +
      '┃ 🕒 TIME  : ' + _now + '\n' +
      '┃ 🆔 ID    : ' + _id + '\n' +
      '┃\n' +
      '╰━━━━━━━━━━━━━━━━━━━━━━╯\n' +
      (_notes.length ? '\n⚠ *NOTES*\n⚠ ' + _notes.join('\n⚠ ') + '\n' : '') +
      '\n🔓 Unlock with ' + prefix + 'lock_ off\n' +
      '⚡ *MZAZI XMD* · Mzazi Tech Inc'
  );
}
