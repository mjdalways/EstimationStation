// ============================================================
// EstimationStation - Room Client
// ============================================================

const escHtml = EstimationDom.escapeMarkup;

let connection = null;
let myConnectionId = null;
let isObserver = false;
let selectedVote = null;
let skipVoteEnabled = false;
let currentEstimateValues = ['0','1','2','3','5','8','13','21','34','55','89','?','☕'];
let timerInterval = null;
let timerSeconds = 0;
var _acManual = { running: false, baseMs: 0, localStart: 0 };  // shared manual count-up timer (see acApplyManualTimer)
let _esConsensusStreak = 0;
let _myVibe = null;
let _counterSpellOutlierId = null;
const VIBE_EMOJIS = ['🚀','😱','😴','🤔','💪','🤷'];
// P1 — Keyboard Shortcuts
let _kbShortcutsEnabled = true;
// P2 — Emoji Reactions
const REACTION_DEFAULT_PALETTE = ['👍','👏','🎉','😂','❤️','🔥','😮','💡'];
let _reactionPalette = [...REACTION_DEFAULT_PALETTE];
let _reactionEnabled = true;
let _reactionLastMs = 0;
const REACTION_RATE_LIMIT_MS = 800;
let _roundVoteOrder  = [];                // connectionIds in order votes were cast this round
let _roundFlipCounts = {};                // connectionId → number of vote changes this round
let _pendingRoomName = null;              // PIN: used when re-joining after PIN_REQUIRED
let _pendingUserName = null;
let _pinJoinPending = false;              // PIN: true while the join-required prompt is open; if it's dismissed without joining, go home
var _isMobile = window.innerWidth <= 600;
window.addEventListener('resize', function() { _isMobile = window.innerWidth <= 600; });
let _pendingIsObserver = false;
let _roundStartMs    = Date.now();        // reset on VotesReset, used for relative timestamps
// Today's game-leaderboard badges (name -> ["gold-hangman","crown",...]), from RoomState /
// DailyBadgesUpdate — rendered as a small overlay on each participant's avatar.
let _dailyBadgesCache = {};
const _BADGE_ICON = { gold: '🥇', silver: '🥈', bronze: '🥉', crown: '👑' };
function _applyDailyBadges(badges) {
    _dailyBadgesCache = badges || {};
    if (typeof renderParticipants === 'function') renderParticipants();
}
let roomState = {
    participants: [],
    stories: [],
    votesRevealed: false,
    autoReveal: false,
    ghostModeEnabled: false,
    revealMajorityFirst: true,  // N3: room-level; overridden by RoomState on join
    timerMode: 'auto',          // count-up timer: auto | manual; overridden by RoomState on join
    currentStoryId: null,
    estimateSet: 'fibonacci',
    history: [],   // full session: { story, votes, stats, voteOrder, flipCounts }
    // AD1 — Host tracking
    isHost: false,
    hostConnectionId: null,
    // AD2 — Settings lock mode: none | ask | hostonly | hidden
    settingsLockMode: 'none',
    // F11/P1 — the server's durable record of every reveal, newest LAST (append order).
    // `history` above is the derived client view of this, newest first; see _rebuildHistory.
    sessionRounds: [],
    // F11/P2, P3, P7 — anchors, absentee pre-votes and the prediction pool.
    referenceStoryIds: [],
    proxyVotes: [],
    countProxyVotes: false,
    myPrediction: null,
    predictionCount: 0,
    predictionScores: []
};
window.roomState = roomState;

// ============================================================
// F11/P1 — session history
//
// The record is now the server's (Room.SessionRounds); this is the browser's view of it.
// Two things live only in the browser and cannot be rebuilt from the server round:
// `voteOrder` (who played first/last) and `flipCounts` (how often each person changed their
// mind) — both are watched live in this tab and neither is worth a broadcast of its own.
// They are kept in a side map keyed by round id and persisted in sessionStorage so an F5
// does not lose the current session's Hall-of-Fame detail for the person who was watching.
// Anything derived from them degrades to zero for rounds this tab never saw, which is the
// honest answer rather than a fabricated one.
// ============================================================
var _roundExtrasKey = 'es_roundExtras_' + ((window.ROOM_CONFIG && ROOM_CONFIG.roomName) || '');
var _roundExtras = {};
try { _roundExtras = JSON.parse(sessionStorage.getItem(_roundExtrasKey) || '{}') || {}; } catch (e) { _roundExtras = {}; }

function _saveRoundExtras() {
    try { sessionStorage.setItem(_roundExtrasKey, JSON.stringify(_roundExtras)); } catch (e) {}
}

// Rounds record votes by Name (the app's stable per-room identity); awards.js and
// analytics.js key by connectionId because that is what a live reveal hands them. Map a name
// onto the connectionId it currently holds so the two views agree for anyone in the room, and
// fall back to a stable synthetic id for people who have since left — `names` on the entry
// keeps their display name resolvable either way.
function _cidForName(name) {
    var p = (roomState.participants || []).find(function (x) { return x.name === name; });
    return (p && p.connectionId) ? p.connectionId : ('nm:' + name);
}

function _historyStatsFor(round, votesByCid) {
    // Mirrors PokerHub.CalculateStats for the fields the client actually consumes. The
    // outlier (`shameParticipantId`) is deliberately NOT reconstructed: it depended on who
    // was in the room at reveal time, and guessing it a week later would put a name in the
    // Hall of Fame's "wolf" column that the round never actually gave it.
    var nums = [];
    Object.keys(votesByCid).forEach(function (cid) {
        var n = parseFloat(String(votesByCid[cid] || '').replace('½', '0.5'));
        if (!isNaN(n)) nums.push(n);
    });
    if (nums.length === 0) {
        return { average: null, min: null, max: null, isConsensus: false,
                 majorityValue: null, outlierValue: null, shameParticipantName: null, shameParticipantId: null };
    }
    var sum = nums.reduce(function (a, b) { return a + b; }, 0);
    return {
        average: Math.round((sum / nums.length) * 10) / 10,
        min: Math.min.apply(null, nums),
        max: Math.max.apply(null, nums),
        isConsensus: nums.every(function (n) { return n === nums[0]; }),
        majorityValue: null, outlierValue: null,
        shameParticipantName: null, shameParticipantId: null
    };
}

function _historyEntryFor(round) {
    var extras = _roundExtras[round.id] || {};
    var votes = {}, names = {};
    Object.keys(round.votes || {}).forEach(function (name) {
        var cid = _cidForName(name);
        votes[cid] = round.votes[name];
        names[cid] = name;
    });
    return {
        roundId: round.id,
        story: round.storyTitle || 'Unnamed',
        votes: votes,
        names: names,
        // The live reveal's own stats object when this tab saw it happen, otherwise derived.
        stats: extras.stats || _historyStatsFor(round, votes),
        voteOrder: (extras.voteOrder || []).slice(),
        flipCounts: Object.assign({}, extras.flipCounts || {}),
        proxyVoters: (round.proxyVoters || []).slice(),
        confidences: round.confidences || {},
        finalEstimate: round.finalEstimate || null,
        wasUnanimous: !!round.wasUnanimous,
        discussionSeconds: round.discussionSeconds || 0,
        roundNumber: round.roundNumber || 1,
        jiraKey: round.jiraKey || null,
        revealedAtUtc: round.revealedAtUtc || null
    };
}

// Set by the VotesRevealed handler, consumed by SessionRoundRecorded (which is the first
// event that knows the round's id).
var _pendingRoundExtras = null;

// Newest first, matching what the reveal handler used to unshift.
function _rebuildHistory() {
    roomState.history = (roomState.sessionRounds || []).slice().reverse().map(_historyEntryFor);
    if (typeof renderVoteHistory === 'function') renderVoteHistory();
}

// P3 (Feature9): user-triggered actions used to fail silently (console-only) while the
// SignalR connection was down/reconnecting — the user just saw nothing happen. Guard the
// highest-impact paths (vote, reveal, chair claim/release, avatar move, chat) so they get
// a toast instead. Throttled so a 10Hz caller (avatarMove) doesn't spam toasts.
var _lastDisconnectedToastMs = 0;
function _ifConnected(fn) {
    if (connection && connection.state === signalR.HubConnectionState.Connected) { fn(); return true; }
    var now = Date.now();
    if (now - _lastDisconnectedToastMs > 4000) {
        _lastDisconnectedToastMs = now;
        _showToastAD('⚠️ Not connected — action not sent', 'warning');
    }
    return false;
}

// Room Scene → SignalR facade. room-scene-3d.js calls these to claim/release a chair
// through the hub (race-safe, server-authoritative). Falls back to local-only when absent.
window.RoomSceneNet = {
    claimChair: function (idx, color) {
        _ifConnected(function () {
            connection.invoke('ClaimChair', idx, color || null).catch(function(e){ console.error('ClaimChair failed', e); });
        });
    },
    releaseChair: function () {
        _ifConnected(function () {
            connection.invoke('ReleaseChair').catch(function(e){ console.error('ReleaseChair failed', e); });
        });
    },
    setLayout: function (layoutJson) {
        if (connection) connection.invoke('SetRoomLayout', layoutJson).catch(function(e){ console.error('SetRoomLayout failed', e); });
    },
    setChairPositions: function (json) {
        if (connection) connection.invoke('SetChairPositions', json).catch(function(e){ console.error('SetChairPositions failed', e); });
    },
    setDecorPositions: function (json) {
        if (connection) connection.invoke('SetDecorPositions', json).catch(function(e){ console.error('SetDecorPositions failed', e); });
    },
    avatarMove: function (x, z, yaw, pose) {
        _ifConnected(function () {
            connection.invoke('AvatarMove', x, z, yaw, pose).catch(function(){});
        });
    },
    avatarStop: function () {
        if (connection) connection.invoke('AvatarStop').catch(function(){});
    },
    hostFreeChair: function (idx) {
        if (connection) connection.invoke('HostFreeChair', idx).catch(function(e){ console.error('HostFreeChair failed', e); });
    },
    broadcastSceneConfig: function (configJson) {
        if (connection) connection.invoke('BroadcastSceneConfig', configJson).catch(function(e){ console.error('BroadcastSceneConfig failed', e); });
    }
};

// Random per-browser id sent on JoinRoom: only the same browser can take over its own old
// session (host role, chair) after a reconnect; someone else using the same display name can't.
var _participantKeyMem = null;
function _participantKey() {
    if (_participantKeyMem) return _participantKeyMem;
    try {
        var k = localStorage.getItem('es_participantKey');
        if (!k) {
            k = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
                : Array.from(crypto.getRandomValues(new Uint8Array(16)), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
            _participantKeyMem = k;
            localStorage.setItem('es_participantKey', k);
        }
        return k;
    } catch (e) {
        if (!_participantKeyMem && window.crypto) {
            _participantKeyMem = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
        }
        return _participantKeyMem;
    }
}

let _mediaSessionConnection;
function _openRoomMediaSession() {
    const connectionId = myConnectionId;
    if (_mediaSessionConnection === connectionId && window.roomMediaReady) return;
    _mediaSessionConnection = connectionId;
    const url = '/api/rooms/' + encodeURIComponent(ROOM_CONFIG.roomName) + '/window-media/session';
    window.roomMediaReady = fetch(url, {
        method: 'POST',
        headers: { 'X-Room-Connection': connectionId, 'X-Room-Browser': _participantKey() || '' }
    }).then(response => response.ok).catch(() => false).then(authorized => {
        if (!authorized && _mediaSessionConnection === connectionId) _mediaSessionConnection = null;
        return authorized;
    });
}

window.roomMediaFetch = async function (suffix = '', options = {}) {
    if (connection?.state === signalR.HubConnectionState.Connected) _openRoomMediaSession();
    await window.roomMediaReady;
    return fetch('/api/rooms/' + encodeURIComponent(ROOM_CONFIG.roomName) + '/window-media' + suffix, {
        ...options, headers: { ...options.headers, 'X-Room-Connection': myConnectionId }
    });
};

// AP1: room identity icon. Host sets; everyone applies to the navbar badge + favicon.
window.setRoomIcon = function (icon) {
    if (connection) connection.invoke('SetRoomIcon', icon || '').catch(function(e){ console.error('SetRoomIcon failed', e); });
};
// Mirrors PokerHub.IsValidRoomIcon: saved rooms may hold older, unchecked values.
var _ROOM_ICON_IMG = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
function _validRoomIcon(icon) {
    if (typeof icon !== 'string' || !icon) return false;
    if (icon.indexOf('data:') === 0) return _ROOM_ICON_IMG.test(icon);
    return icon.length <= 16 && !/[<>"'&`\\]/.test(icon);
}
function _applyRoomIcon(icon) {
    if (!_validRoomIcon(icon)) icon = null;
    var badge = document.getElementById('roomIconBadge');
    if (badge) {
        if (icon) {
            badge.classList.remove('d-none'); badge.classList.add('d-inline-flex');
            if (icon.indexOf('data:') === 0) {
                var img = EstimationDom.image(icon, 'Room icon');
                if (img) {
                    img.style.cssText = 'height:26px;width:26px;object-fit:cover;border-radius:5px;';
                    badge.replaceChildren(img);
                } else {
                    badge.replaceChildren();
                }
            } else {
                badge.textContent = icon;
            }
        } else {
            badge.classList.add('d-none'); badge.classList.remove('d-inline-flex'); badge.replaceChildren();
        }
    }
    _setFavicon(icon);
}
function _setFavicon(icon) {
    try {
        var href;
        if (!icon) return;
        if (icon.indexOf('data:') === 0) { href = icon; }
        else {
            // Render the emoji to a 64×64 canvas → data URL.
            var c = document.createElement('canvas'); c.width = 64; c.height = 64;
            var x = c.getContext('2d');
            x.font = '52px serif'; x.textAlign = 'center'; x.textBaseline = 'middle';
            x.fillText(icon, 32, 36);
            href = c.toDataURL('image/png');
        }
        var link = document.querySelector('link[rel="icon"]');
        if (!link) { link = document.createElement('link'); link.rel = 'icon'; document.head.appendChild(link); }
        link.href = href;
    } catch (e) {}
}

// AQ5: whiteboard → SignalR facade. whiteboard.js calls these to sync strokes.
window.WhiteboardNet = {
    draw: function (strokeJson) {
        if (connection) connection.invoke('WhiteboardDraw', strokeJson).catch(function(e){ console.error('WhiteboardDraw failed', e); });
    },
    clear: function () {
        if (connection) connection.invoke('WhiteboardClear').catch(function(e){ console.error('WhiteboardClear failed', e); });
    }
};

// Shared game-setup facade. Every in-room game uses the same "first participant of the day
// locks the settings in for the room" mechanic, so they all configure through one hub method
// with a flat { key: int } settings map (booleans as 0/1). See game-settings.js for the form
// and PokerHub.GameConfigure for the server side.
window.GameSettingsNet = {
    configure: function (game, settings) {
        if (connection) connection.invoke('GameConfigure', game, settings || {}).catch(function(e){ console.error('GameConfigure failed', e); });
    }
};

// Five Letters → SignalR facade. fiveletters.js calls these to submit guesses / reshuffle.
// (Setup goes through GameSettingsNet.configure like every other game.)
window.FiveLettersNet = {
    guess: function (word) {
        if (connection) connection.invoke('FiveLettersGuess', word).catch(function(e){ console.error('FiveLettersGuess failed', e); });
    },
    newGame: function () {
        if (connection) connection.invoke('FiveLettersNewGame').catch(function(e){ console.error('FiveLettersNewGame failed', e); });
    }
};

// Crossword → SignalR facade. crossword.js calls these to fill cells / reshuffle.
window.CrosswordNet = {
    fill: function (row, col, letter) {
        if (connection) connection.invoke('CrosswordFill', row, col, letter).catch(function(e){ console.error('CrosswordFill failed', e); });
    },
    newGame: function () {
        if (connection) connection.invoke('CrosswordNewGame').catch(function(e){ console.error('CrosswordNewGame failed', e); });
    },
    setMode: function (mode) {
        if (connection) connection.invoke('CrosswordSetMode', mode).catch(function(e){ console.error('CrosswordSetMode failed', e); });
    }
};

// Hangman → SignalR facade. hangman.js calls these to guess letters / reshuffle.
window.HangmanNet = {
    guessLetter: function (letter) {
        if (connection) connection.invoke('HangmanGuessLetter', letter).catch(function(e){ console.error('HangmanGuessLetter failed', e); });
    },
    newGame: function () {
        if (connection) connection.invoke('HangmanNewGame').catch(function(e){ console.error('HangmanNewGame failed', e); });
    },
    setMode: function (mode) {
        if (connection) connection.invoke('HangmanSetMode', mode).catch(function(e){ console.error('HangmanSetMode failed', e); });
    }
};

// Word Search → SignalR facade. wordsearch.js calls these to submit found words / reshuffle.
window.WordSearchNet = {
    submit: function (word, startRow, startCol, endRow, endCol) {
        if (connection) connection.invoke('WordSearchSubmit', word, startRow, startCol, endRow, endCol).catch(function(e){ console.error('WordSearchSubmit failed', e); });
    },
    newGame: function () {
        if (connection) connection.invoke('WordSearchNewGame').catch(function(e){ console.error('WordSearchNewGame failed', e); });
    },
    setMode: function (mode) {
        if (connection) connection.invoke('WordSearchSetMode', mode).catch(function(e){ console.error('WordSearchSetMode failed', e); });
    }
};

// Letter Hive → SignalR facade. letterhive.js calls these to submit words / reshuffle.
window.LetterHiveNet = {
    submit: function (word) {
        if (connection) connection.invoke('LetterHiveSubmit', word).catch(function(e){ console.error('LetterHiveSubmit failed', e); });
    },
    newGame: function () {
        if (connection) connection.invoke('LetterHiveNewGame').catch(function(e){ console.error('LetterHiveNewGame failed', e); });
    },
    setMode: function (mode) {
        if (connection) connection.invoke('LetterHiveSetMode', mode).catch(function(e){ console.error('LetterHiveSetMode failed', e); });
    }
};

// Jumble → SignalR facade. jumble.js calls these to guess words / the final answer / reshuffle.
window.JumbleNet = {
    guessWord: function (index, guess) {
        if (connection) connection.invoke('JumbleGuessWord', index, guess).catch(function(e){ console.error('JumbleGuessWord failed', e); });
    },
    guessFinal: function (guess) {
        if (connection) connection.invoke('JumbleGuessFinal', guess).catch(function(e){ console.error('JumbleGuessFinal failed', e); });
    },
    newGame: function () {
        if (connection) connection.invoke('JumbleNewGame').catch(function(e){ console.error('JumbleNewGame failed', e); });
    },
    setMode: function (mode) {
        if (connection) connection.invoke('JumbleSetMode', mode).catch(function(e){ console.error('JumbleSetMode failed', e); });
    }
};

// Acrostic → SignalR facade. acrostic.js calls these to fill cells / reshuffle.
window.AcrosticNet = {
    fill: function (position, letter) {
        if (connection) connection.invoke('AcrosticFill', position, letter).catch(function(e){ console.error('AcrosticFill failed', e); });
    },
    newGame: function () {
        if (connection) connection.invoke('AcrosticNewGame').catch(function(e){ console.error('AcrosticNewGame failed', e); });
    },
    setMode: function (mode) {
        if (connection) connection.invoke('AcrosticSetMode', mode).catch(function(e){ console.error('AcrosticSetMode failed', e); });
    }
};

// Leaderboard → SignalR facade. leaderboard.js calls this to fetch a game/range view on demand.
window.LeaderboardNet = {
    get: function (game, range) {
        if (connection) connection.invoke('GetLeaderboard', game, range).catch(function(e){ console.error('GetLeaderboard failed', e); });
    }
};

// Four Groups → SignalR facade. fourgroups.js calls these to submit a group / reshuffle.
window.FourGroupsNet = {
    submit: function (words) {
        if (connection) connection.invoke('FourGroupsSubmit', words || []).catch(function(e){ console.error('FourGroupsSubmit failed', e); });
    },
    newGame: function () {
        if (connection) connection.invoke('FourGroupsNewGame').catch(function(e){ console.error('FourGroupsNewGame failed', e); });
    },
    setMode: function (mode) {
        if (connection) connection.invoke('FourGroupsSetMode', mode).catch(function(e){ console.error('FourGroupsSetMode failed', e); });
    }
};

// ============================================================
// Feature 11 — Ceremony Suite facades
// One thin wrapper per hub surface, same shape as every other *Net above: the modules never
// touch `connection` directly, so a rename or a guard lands in exactly one place.
// ============================================================

// P4 — Retro Mode. Every call is a mutation the server re-validates and re-broadcasts; the
// module renders only what comes back, never its own optimistic copy (the Collect-phase
// visibility rules are server-enforced and a local guess would leak them).
window.RetroNet = {
    start: function (title, sprintName, sprintGoal, format, anonymous, votesPerPerson) {
        _ifConnected(function () {
            connection.invoke('RetroStart', title || '', sprintName || '', sprintGoal || '',
                format || 'default', !!anonymous, votesPerPerson || 3)
                .catch(function(e){ console.error('RetroStart failed', e); });
        });
    },
    openBoard: function (boardId) {
        if (connection) connection.invoke('RetroOpenBoard', boardId || null).catch(function(e){ console.error('RetroOpenBoard failed', e); });
    },
    setPhase: function (phase) {
        _ifConnected(function () {
            connection.invoke('RetroSetPhase', phase).catch(function(e){ console.error('RetroSetPhase failed', e); });
        });
    },
    setPaused: function (paused) {
        if (connection) connection.invoke('RetroSetPaused', !!paused).catch(function(e){ console.error('RetroSetPaused failed', e); });
    },
    setVotesPerPerson: function (n) {
        if (connection) connection.invoke('RetroSetVotesPerPerson', n).catch(function(e){ console.error('RetroSetVotesPerPerson failed', e); });
    },
    addNote: function (columnKey, text, colour) {
        _ifConnected(function () {
            connection.invoke('RetroAddNote', columnKey, text, colour || null).catch(function(e){ console.error('RetroAddNote failed', e); });
        });
    },
    editNote: function (noteId, text, colour) {
        if (connection) connection.invoke('RetroEditNote', noteId, text === undefined ? null : text, colour || null).catch(function(e){ console.error('RetroEditNote failed', e); });
    },
    // 60ms-throttled server-side; sends a delta back (RetroNoteMoved), not a full re-render.
    moveNote: function (noteId, columnKey, x, y) {
        if (connection) connection.invoke('RetroMoveNote', noteId, columnKey || null, x, y).catch(function(){});
    },
    deleteNote: function (noteId) {
        if (connection) connection.invoke('RetroDeleteNote', noteId).catch(function(e){ console.error('RetroDeleteNote failed', e); });
    },
    groupNotes: function (noteId, targetId, title) {
        if (connection) connection.invoke('RetroGroupNotes', noteId, targetId || null, title || null).catch(function(e){ console.error('RetroGroupNotes failed', e); });
    },
    vote: function (targetId, delta) {
        _ifConnected(function () {
            connection.invoke('RetroVote', targetId, delta).catch(function(e){ console.error('RetroVote failed', e); });
        });
    },
    setTopic: function (topicId, markDiscussed) {
        if (connection) connection.invoke('RetroSetTopic', topicId || null, !!markDiscussed).catch(function(e){ console.error('RetroSetTopic failed', e); });
    },
    linkNote: function (noteId, issueKey, roundId) {
        if (connection) connection.invoke('RetroLinkNote', noteId, issueKey || null, roundId || null).catch(function(e){ console.error('RetroLinkNote failed', e); });
    },
    addAction: function (text, owner, dueDate, sourceNoteIds) {
        _ifConnected(function () {
            connection.invoke('RetroAddAction', text, owner || null, dueDate || null, sourceNoteIds || null)
                .catch(function(e){ console.error('RetroAddAction failed', e); });
        });
    },
    updateAction: function (actionId, text, owner, dueDate, status) {
        if (connection) connection.invoke('RetroUpdateAction', actionId,
            text === undefined ? null : text, owner === undefined ? null : owner,
            dueDate === undefined ? null : dueDate, status || null)
            .catch(function(e){ console.error('RetroUpdateAction failed', e); });
    },
    pushActionToJira: function (domain, email, token, projectKey, issueType, actionId) {
        if (connection) connection.invoke('RetroPushActionToJira', domain, email, token, projectKey, issueType, actionId)
            .catch(function(e){ console.error('RetroPushActionToJira failed', e); });
    },
    fetchSprint: function (domain, email, token, sprintId, storyPointsField) {
        if (connection) connection.invoke('RetroFetchSprint', domain, email, token, sprintId, storyPointsField || null)
            .catch(function(e){ console.error('RetroFetchSprint failed', e); });
    },
    close: function () {
        if (connection) connection.invoke('RetroClose').catch(function(e){ console.error('RetroClose failed', e); });
    }
};

// P5 — standup / round robin.
window.StandupNet = {
    start: function (order, secondsPerPerson) {
        _ifConnected(function () {
            connection.invoke('StandupStart', order || 'seating', secondsPerPerson || 90)
                .catch(function(e){ console.error('StandupStart failed', e); });
        });
    },
    advance: function (direction, skip) {
        _ifConnected(function () {
            connection.invoke('StandupAdvance', direction === undefined ? 1 : direction, !!skip)
                .catch(function(e){ console.error('StandupAdvance failed', e); });
        });
    },
    stop: function () {
        if (connection) connection.invoke('StandupStop').catch(function(e){ console.error('StandupStop failed', e); });
    },
    setNote: function (yesterday, today, blockers) {
        if (connection) connection.invoke('StandupSetNote', yesterday || null, today || null, blockers || null)
            .catch(function(e){ console.error('StandupSetNote failed', e); });
    },
    blockerToRetro: function (text) {
        if (connection) connection.invoke('StandupBlockerToRetro', text).catch(function(e){ console.error('StandupBlockerToRetro failed', e); });
    }
};

// P2 — reference deck (calibration anchors). Host-gated server-side.
window.ReferenceDeckNet = {
    set: function (storyIds) {
        if (connection) connection.invoke('SetReferenceStories', storyIds || []).catch(function(e){ console.error('SetReferenceStories failed', e); });
    }
};

// P3 — proxy/absentee voting. Only the host-side toggle lives here; the pre-vote page itself
// runs its own tiny connection (see Views/Room/Prevote.cshtml) because it deliberately never
// joins the room.
window.ProxyVoteNet = {
    setCounted: function (enabled) {
        if (connection) connection.invoke('SetCountProxyVotes', !!enabled).catch(function(e){ console.error('SetCountProxyVotes failed', e); });
    }
};

// P7 — estimate prediction pool.
window.PredictionNet = {
    cast: function (value) {
        _ifConnected(function () {
            connection.invoke('CastPrediction', value === undefined ? null : value)
                .catch(function(e){ console.error('CastPrediction failed', e); });
        });
    }
};

// P8 — team pet. Adoption and renaming are host-gated server-side; the enable switch is a
// room setting, and the per-viewer hide is localStorage-only (see pet.js).
window.PetNet = {
    adopt: function (species, name) {
        if (connection) connection.invoke('AdoptPet', species, name).catch(function(e){ console.error('AdoptPet failed', e); });
    },
    rename: function (name) {
        if (connection) connection.invoke('RenamePet', name).catch(function(e){ console.error('RenamePet failed', e); });
    },
    setEnabled: function (enabled) {
        if (connection) connection.invoke('SetPetEnabled', !!enabled).catch(function(e){ console.error('SetPetEnabled failed', e); });
    }
};

function _syncRoomScene() {
    if (window.RoomScene && typeof window.RoomScene.syncRoom === 'function') {
        window.RoomScene.syncRoom(roomState);
    }
}

// ============================================================
// SignalR Connection
// ============================================================
// P3 (Feature9): fixed top-of-page banner surfacing connection state — previously a
// server bounce left every tab looking normal (no banner, silently-failing clicks)
// while SignalR quietly gave up retrying after ~40s.
var _connBanner = null;
// True once we've been reconnecting/closed long enough that the server may have restarted
// (rooms are in-memory — a restart resets room state). Checked against the next RoomState
// snapshot's participant count as a heuristic for "did the room just get wiped".
var _connWasDown = false;
var _pendingResyncCheck = false;
function _ensureConnBanner() {
    if (_connBanner) return _connBanner;
    var el = document.createElement('div');
    el.id = 'conn-banner';
    el.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2000;text-align:center;' +
        'padding:6px 12px;font:600 0.85rem sans-serif;display:none;color:#fff;';
    document.body.appendChild(el);
    _connBanner = el;
    return el;
}
function _showConnBanner(kind, html) {
    var el = _ensureConnBanner();
    el.innerHTML = html;
    el.style.display = '';
    el.style.background = kind === 'reconnecting' ? '#b45309' : kind === 'closed' ? '#b91c1c' : '#15803d';
}
function _hideConnBanner() { if (_connBanner) _connBanner.style.display = 'none'; }

async function initSignalR() {
    connection = new signalR.HubConnectionBuilder()
        .withUrl('/pokerhub')
        .withAutomaticReconnect({
            nextRetryDelayInMilliseconds: function (ctx) {
                // 0s, 2s, 5s, 10s, then every 15s forever — never return null (give up).
                var steps = [0, 2000, 5000, 10000];
                return ctx.previousRetryCount < steps.length ? steps[ctx.previousRetryCount] : 15000;
            }
        })
        .build();

    registerHandlers();

    connection.onreconnecting(function () {
        _connWasDown = true;
        document.body.classList.add('conn-lost');
        _showConnBanner('reconnecting', '⚠ Connection lost — reconnecting…');
    });
    connection.onclose(function () {
        _connWasDown = true;
        document.body.classList.add('conn-lost');
        _showConnBanner('closed', '✖ Disconnected — <button data-action-click="reload-room" style="margin-left:8px;padding:2px 10px;border:none;border-radius:4px;cursor:pointer;">Reload</button>');
    });

    try {
        await connection.start();
        myConnectionId = connection.connectionId;
        // Room Scene reads window.ROOM_CONFIG.connectionId to know which seat is "mine".
        if (window.ROOM_CONFIG) ROOM_CONFIG.connectionId = myConnectionId;
        const _savedPin = sessionStorage.getItem('es_roomPin_' + ROOM_CONFIG.roomName) || null;
        await connection.invoke('JoinRoom', ROOM_CONFIG.roomName, ROOM_CONFIG.playerName, isObserver, _savedPin, _participantKey());
        if (typeof initVoiceRecognition === 'function') initVoiceRecognition();
        _promptSoundPreferenceOnce();
    } catch (err) {
        console.error('SignalR connection failed:', err);
        document.body.classList.add('conn-lost');
        _showConnBanner('reconnecting', '⚠ Connection lost — reconnecting…');
        setTimeout(initSignalR, 5000);
    }
}

// ============================================================
// Event Handlers
// ============================================================
function registerHandlers() {
    connection.on('PlanningOnlyUpdated', _applyPlanningOnly);
    connection.on('RoomIconDesignUpdated', (pixels, version) => window.RoomIconDesigner?.load(pixels, version));
    connection.on('ReflectionBoardUpdated', _applyReflectionBoard);
    connection.on('RoomState', (state) => {
        _openRoomMediaSession();
        // P3 (Feature9): rooms are in-memory server-side — a restart during an outage
        // recreates an EMPTY room on rejoin. Heuristic: we just came back from a real
        // outage and the fresh snapshot has only me where the room previously had others.
        if (_pendingResyncCheck) {
            _pendingResyncCheck = false;
            var _newCount = (state.participants || []).length;
            if (_newCount === 1 && roomState.participants.length > 1) {
                _showToastAD('♻️ Room state was reset by the server', 'warning');
            }
        }
        roomState.participants = state.participants || [];
        roomState.stories = state.stories || [];
        roomState.votesRevealed = state.votesRevealed;
        roomState.autoReveal = state.autoReveal;
        roomState.ghostModeEnabled = state.ghostModeEnabled || false;
        roomState.revealMajorityFirst = state.revealMajorityFirst !== false; // N3: default true
        roomState.currentStoryId = state.currentStoryId;
        roomState.estimateSet = state.estimateSet;
        acApplyTimerMode(state.timerMode, state.manualTimer);  // count-up timer mode + shared state
        roomState.hasPin = state.hasPin === true;
        currentEstimateValues = state.estimateValues || currentEstimateValues;
        // AD1 — host fields
        roomState.isHost = state.isHost === true;
        _applyPlanningOnly(state.planningOnly === true);
        _applyReflectionBoard(state.reflectionBoardCode);
        window.RoomPush?.configure(state.roomPushKey, state.roomPushSubscribed);
        roomState.hostConnectionId = state.hostConnectionId || null;
        roomState.settingsLockMode = state.settingsLockMode || 'none';
        roomState.leaveRequestTimeoutSeconds = state.leaveRequestTimeoutSeconds || 60;
        _syncLeaveTimeoutSelect();

        document.getElementById('autoRevealCheck').checked = state.autoReveal;
        var rmfChk = document.getElementById('revealMajorityCheck');
        if (rmfChk) rmfChk.checked = state.revealMajorityFirst !== false;
        document.getElementById('estimateSetSelect').value = state.estimateSet || 'fibonacci';
        if (state.estimateSet === 'custom') {
            document.getElementById('customEstimatesDiv').style.display = 'block';
            if (state.customEstimates) document.getElementById('customEstimatesInput').value = state.customEstimates;
        }

        // Sync PIN badge
        const _pinBadge = document.getElementById('pinBadge');
        if (_pinBadge) _pinBadge.style.display = state.hasPin ? '' : 'none';
        const _pinBtn = document.getElementById('pinBtn');
        if (_pinBtn) _pinBtn.classList.toggle('btn-warning', !!state.hasPin);

        // C5: after a reconnect, the server's authoritative state may show I haven't voted
        // (round was reset, or the vote never made it through before the drop) even though
        // my local selectedVote still highlights a card. Sync before rendering so the card
        // selection never lies about what the server actually has.
        const _me = roomState.participants.find(p => p.connectionId === myConnectionId);
        if (_me && !_me.hasVoted) selectedVote = null;

        // UI repaint is best-effort: RoomState can arrive before DOMContentLoaded, and a
        // missing element must not abort the state application below (claims, layout, …).
        try {
        renderCards();
        renderParticipants();
        renderStories();
        updateCurrentStoryDisplay();
        _updateGhostToggleBtn();
        _updateSprintDashboard();
        // AD1 — Apply host/lock UI after render
        _applyHostLockUI();
        // AD5 — Show setup prompt only on the very first join of a freshly created room
        // (server-tracked one-shot flag), never on later host logins.
        // P9.3: sequenced behind the sound-preference prompt (see _seqMaybeShowHost)
        // instead of showing both modals stacked.
        if (state.isHost && state.showSetupPrompt) {
            _seqHostReady = true;
            setTimeout(_seqMaybeShowHost, 800);
        }

        if (state.votesRevealed) {
            const votes = {};
            state.participants.forEach(p => { if (p.vote) votes[p.connectionId] = p.vote; });
            showStats(votes);
        }

        // AC1: Start timer for any story already active when user joins/reconnects
        acStartStoryTimer(state.currentStoryId || null);
        } catch (e) { console.error('RoomState UI render failed:', e); }

        // Room Scene: apply the server-persisted shared scene config so everyone renders
        // the same room (chair count, window view, chair type, etc.) on join/reconnect.
        if (state.sceneConfig && window.RoomScene && RoomScene.updateConfig) {
            try { RoomScene.updateConfig(JSON.parse(state.sceneConfig), /*silent=*/true); } catch(e) {}
        }
        // Room Scene: load the authoritative seating so we immediately see who sits where.
        // room-scene-3d.js is an ES module, so this RoomState can arrive before window.RS3D
        // exists — buffer the snapshot and the module consumes it as soon as it loads.
        if (window.RS3D && RS3D.setClaimsFromServer) {
            RS3D.setClaimsFromServer(state.chairClaims || []);
            if (state.roomLayout) RS3D.applyRemoteLayout(state.roomLayout);
            if (state.chairPositions) RS3D.applyChairPositions(state.chairPositions);
            if (state.decorPositions) RS3D.applyDecorPositions(state.decorPositions);
        } else {
            window._rs3dPendingState = state;
        }
        if (window.Whiteboard && Whiteboard.loadStrokes) Whiteboard.loadStrokes(state.whiteboardStrokes || []);
        // The shared game setup form (game-settings.js) reads which games still need setting
        // up, their locked-in values and their allowed ranges off window.roomState rather than
        // off a state snapshot it never sees, so mirror those three maps here — before the
        // per-game loadState calls below, which is what triggers the form to render.
        roomState.gameNeedsSetup = state.gameNeedsSetup || {};
        roomState.gameSettings = state.gameSettings || {};
        roomState.gameLimits = state.gameLimits || {};
        if (window.FiveLetters && FiveLetters.loadState) FiveLetters.loadState(state);
        if (window.Crossword && Crossword.loadState) Crossword.loadState(state);
        if (window.Hangman && Hangman.loadState) Hangman.loadState(state);
        if (window.WordSearch && WordSearch.loadState) WordSearch.loadState(state);
        if (window.LetterHive && LetterHive.loadState) LetterHive.loadState(state);
        if (window.Jumble && Jumble.loadState) Jumble.loadState(state);
        if (window.Acrostic && Acrostic.loadState) Acrostic.loadState(state);
        if (window.FourGroups && FourGroups.loadState) FourGroups.loadState(state);
        if (window.Leaderboard && Leaderboard.loadState) Leaderboard.loadState(state);
        _applyDailyBadges(state.dailyBadges || {});
        _applyRoomIcon(state.roomIcon || null);
        window.RoomIconDesigner?.load(state.roomIconPixels, state.roomIconDesignVersion, true);

        // ---- Feature 11 -------------------------------------------------------------
        // P1: the whole point — history now arrives with the state, so Hall of Fame and
        // Analytics are visible to late joiners and survive an F5 instead of being dead
        // code for everyone who didn't watch every reveal in this tab.
        roomState.sessionRounds = state.sessionRounds || [];
        _rebuildHistory();

        roomState.referenceStoryIds = state.referenceStoryIds || [];
        roomState.proxyVotes        = state.proxyVotes || [];
        roomState.countProxyVotes   = state.countProxyVotes === true;
        roomState.myPrediction      = state.myPrediction || null;
        roomState.predictionCount   = state.predictionCount || 0;
        roomState.predictionScores  = state.predictionScores || [];
        roomState.retroLimits       = state.retroLimits || {};
        roomState.retroFormats      = state.retroFormats || [];
        roomState.standupLimits     = state.standupLimits || {};
        try {
            _renderReferenceDeck();
            _renderProxyVotes();
            _renderPredictionPanel();
            _syncCountProxyVotesToggle();
        } catch (e) { console.error('F11 render failed:', e); }

        if (window.Retro   && Retro.loadState)   Retro.loadState(state);
        if (window.Standup && Standup.loadState) Standup.loadState(state);
        if (window.Pet     && Pet.loadState)     Pet.loadState(state);
        if (window.SessionRecap && SessionRecap.loadState) SessionRecap.loadState(state);
    });

    connection.on('ParticipantJoined', (p) => {
        // Belt-and-suspenders dedupe: a same-name reconciliation on the server sends
        // ParticipantLeft/ParticipantJoined in order now, but this guards against any
        // stray duplicate (e.g. reordering during a reconnect) leaving two entries.
        roomState.participants = roomState.participants.filter(x => x.connectionId !== p.connectionId);
        roomState.participants.push(p);
        renderParticipants();
        appendChat('System', `${p.name} joined the room`, null);
        _syncRoomScene();
    });

    connection.on('ParticipantLeft', (connectionId, name) => {
        roomState.participants = roomState.participants.filter(p => p.connectionId !== connectionId);
        renderParticipants();
        // Free any Room Scene chair they were sitting in + remove their roaming avatar.
        if (window.RS3D && RS3D.releaseByConnection) RS3D.releaseByConnection(connectionId);
        if (window.RS3D && RS3D.clearRoamer) RS3D.clearRoamer(connectionId);
        appendChat('System', `${name} left the room`, null);
    });

    connection.on('NameUpdated', (connectionId, newName) => {
        const p = roomState.participants.find(p => p.connectionId === connectionId);
        if (p) {
            const oldName = p.name;
            p.name = newName;
            renderParticipants();
            if (connectionId === connection.connectionId) {
                document.getElementById('displayName').textContent = newName;
            }
            appendChat('System', `${oldName} changed name to ${newName}`, null);
        }
    });

    connection.on('VoteCast', (connectionId, hasVoted) => {
        const p = roomState.participants.find(p => p.connectionId === connectionId);
        if (p) {
            const wasVoted = p.hasVoted;
            if (hasVoted) {
                if (p.hasVoted) {
                    // already voted — this is a change
                    _roundFlipCounts[connectionId] = (_roundFlipCounts[connectionId] || 0) + 1;
                } else {
                    _roundVoteOrder.push(connectionId);
                }
            }
            p.hasVoted = hasVoted;
            renderParticipants();
            if (connectionId === connection.connectionId) {
                const showConf = localStorage.getItem('es_showConfidence') !== '0';
                const sel = document.getElementById('confidenceSelector');
                if (sel) sel.style.display = (hasVoted && showConf) ? 'block' : 'none';
            }
            if (hasVoted && !wasVoted) {
                const badge = document.querySelector('[data-connection-id="' + connectionId + '"]');
                if (badge) {
                    // X1: flip animation when badge transitions to voted state
                    if (localStorage.getItem('es_flipOnVote') !== '0') {
                        badge.classList.add('poker-flip');
                        setTimeout(() => badge.classList.remove('poker-flip'), 500);
                    }
                    // card burst particle effect
                    if (typeof triggerCardBurst === 'function') {
                        const r = badge.getBoundingClientRect();
                        triggerCardBurst((r.left + r.width / 2) / window.innerWidth,
                                        (r.top  + r.height / 2) / window.innerHeight);
                    }
                }
            }
        }
    });

    connection.on('VotesRevealed', (votes, stats) => {
        roomState.votesRevealed = true;
        if (typeof stopTimerAudio === 'function') stopTimerAudio();
        const vibePanel = document.getElementById('vibeCheckPanel');
        if (vibePanel) vibePanel.style.display = 'none';
        const confSel = document.getElementById('confidenceSelector');
        if (confSel) confSel.style.display = 'none';
        roomState.participants.forEach(p => {
            if (votes[p.connectionId] !== undefined) p.vote = votes[p.connectionId];
        });
        document.getElementById('revealBtn').style.display = 'none';
        document.getElementById('hideBtn').style.display = 'block';
        const _revealContainer = document.getElementById('participantsContainer');
        const _usePokerReveal = typeof getCelebrationSettings === 'function' && getCelebrationSettings().pokerReveal !== false;
        if (_usePokerReveal) {
            _sequentialReveal(votes, stats);
        } else {
            if (_revealContainer) _revealContainer.classList.add('revealing');
            renderParticipants();
            setTimeout(() => { if (_revealContainer) _revealContainer.classList.remove('revealing'); }, 600);
        }
        if (stats) { if (stats.isConsensus) { _esConsensusStreak++; } else { _esConsensusStreak = 0; } }
        showStats(votes, stats, true);
        if (stats && stats.isConsensus && _esConsensusStreak >= 3 && typeof triggerStreakCelebration === 'function') {
            triggerStreakCelebration(_esConsensusStreak);
            var _fThresh = (typeof getCelebrationSettings === 'function' ? getCelebrationSettings().finisherThreshold : 4) || 4;
            if (_esConsensusStreak >= _fThresh && typeof triggerFinisher === 'function') {
                setTimeout(function() { triggerFinisher(_esConsensusStreak); }, 700);
            }
        }
        var _ss = typeof getShameSettings === 'function' ? getShameSettings() : { enabled: true };
        if (_ss.enabled && typeof triggerShame === 'function') triggerShame(stats);
        if (typeof triggerBattle === 'function') triggerBattle(votes, stats);
        if (stats && !stats.isConsensus) {
            var _disc = typeof getDiscussionSettings === 'function' ? getDiscussionSettings() : {};
            if (_disc.enabled) {
                if (typeof triggerDiscussionTimer === 'function') triggerDiscussionTimer(stats.shameParticipantId || null);
            } else if (stats.shameParticipantId && typeof triggerFloorIsLava === 'function') {
                triggerFloorIsLava(stats.shameParticipantId);
            }
        }

        _counterSpellOutlierId = (stats && stats.shameParticipantId) || null;
        _renderCounterSpellButton(stats);

        // F11/P1 — history is no longer built here. The server records the round and sends
        // SessionRoundRecorded right behind this event; all that is browser-only is the
        // live-watched detail (vote order, flip counts, the authoritative stats object),
        // which is parked here and filed against the round id when it lands.
        _pendingRoundExtras = {
            stats: stats || null,
            voteOrder:  _roundVoteOrder.slice(),
            flipCounts: Object.assign({}, _roundFlipCounts)
        };
        if (typeof saveVelocityForSession === 'function') saveVelocityForSession();
        _renderPredictionPanel();   // F11/P7 — calls are locked; the panel hides itself
        _renderProxyVotes();        // F11/P3 — pre-cast values become visible with the rest
        _qTryDesktopNotify(stats);  // Q2
    });

    connection.on('VotesHidden', () => {
        roomState.votesRevealed = false;
        _renderPredictionPanel();
        _renderProxyVotes();
        document.getElementById('revealBtn').style.display = 'block';
        document.getElementById('hideBtn').style.display = 'none';
        document.getElementById('statsBar').style.display = 'none';
        renderParticipants();
    });

    connection.on('VotesReset', () => {
        roomState.votesRevealed = false;
        selectedVote = null;
        _counterSpellOutlierId = null;
        _roundVoteOrder  = [];
        _roundFlipCounts = {};
        _roundStartMs    = Date.now();
        // No story selected: the count-up timer measures the round, so a reset restarts it.
        if (!roomState.currentStoryId) acRestartRoundTimer();
        _hideCounterSpellButton();
        if (typeof stopFloorIsLava === 'function') stopFloorIsLava();
        if (typeof stopDiscussionTimer === 'function') stopDiscussionTimer();
        roomState.participants.forEach(p => { p.vote = null; p.hasVoted = false; p.isGhost = false; p.confidence = null; });
        const confSel = document.getElementById('confidenceSelector');
        if (confSel) { confSel.style.display = 'none'; _updateConfidenceUI(0); }
        document.getElementById('revealBtn').style.display = 'block';
        document.getElementById('hideBtn').style.display = 'none';
        document.getElementById('statsBar').style.display = 'none';
        _myVibe = null;
        localStorage.removeItem('es_hideVibeCheck'); // reset vibe hide on new round
        const vibePanel = document.getElementById('vibeCheckPanel');
        if (vibePanel) vibePanel.style.display = '';
        const vibeClearBtn = document.getElementById('vibeClearBtn');
        if (vibeClearBtn) vibeClearBtn.classList.add('d-none');
        renderVibeDisplay({});
        renderCards();
        renderParticipants();
        // F11/P7 — a fresh round collects fresh calls; the server already cleared them.
        roomState.myPrediction = null;
        roomState.predictionCount = 0;
        _renderPredictionPanel();
    });

    connection.on('GhostModeToggled', (enabled, togglerName) => {
        roomState.ghostModeEnabled = enabled;
        _showGhostInfoBar(enabled, togglerName);
        _updateGhostToggleBtn();
        renderCards();
    });

    connection.on('CounterSpellCast', (casterConnectionId, casterName) => {
        const p = roomState.participants.find(p => p.connectionId === casterConnectionId);
        if (p) p.counterUsed = true;
        _hideCounterSpellButton();
        if (typeof triggerChickenOverlay === 'function') triggerChickenOverlay(casterConnectionId);
        _showCounterSpellToast(casterName);
    });

    connection.on('StoryAdded', (story) => {
        roomState.stories.push(story);
        renderStories();
    });

    connection.on('StoriesImported', (stories, source) => {
        stories.forEach(s => roomState.stories.push(s));
        renderStories();
        if (source === 'github') return;
        const status = document.getElementById('jiraImportStatus');
        if (status) {
            status.textContent = `✅ Imported ${stories.length} stor${stories.length === 1 ? 'y' : 'ies'}`;
            setTimeout(() => { status.textContent = ''; }, 3000);
        }
    });

    connection.on('JiraWriteResult', (jiraKey, success, error) => {
        var iconEl = document.getElementById('jira-wb-' + jiraKey);
        if (iconEl) {
            iconEl.textContent = success ? '✅' : '❌';
            iconEl.title = success ? 'Written to Jira' : ('Write failed: ' + (error || 'unknown'));
            setTimeout(function() { if (iconEl) iconEl.textContent = ''; }, 8000);
        }
    });

    connection.on('StoryUpdated', (storyId, title) => {
        const s = roomState.stories.find(s => s.id === storyId);
        if (s) { s.title = title; renderStories(); updateCurrentStoryDisplay(); }
    });

    connection.on('StoryNotesUpdated', (storyId, notes) => {
        const s = roomState.stories.find(s => s.id === storyId);
        if (s) { s.notes = notes; renderStories(); _updateCurrentStoryNote(); }
    });

    connection.on('CurrentStoryChanged', (storyId) => {
        roomState.currentStoryId = storyId;
        selectedVote = null;
        updateCurrentStoryDisplay();
        renderStories();
        renderCards();
        acStartStoryTimer(storyId);  // AC1: start per-story timer
        // F11 — the pre-vote strip and the prediction pool are both per-story; the proxy
        // values for the new story ride in on the next RoomState/ProxyVotesUpdated.
        roomState.proxyVotes = [];
        roomState.myPrediction = null;
        roomState.predictionCount = 0;
        _renderProxyVotes();
        _renderPredictionPanel();
    });

    connection.on('StoryDeleted', (storyId) => {
        roomState.stories = roomState.stories.filter(s => s.id !== storyId);
        if (roomState.currentStoryId === storyId) roomState.currentStoryId = null;
        renderStories();
        updateCurrentStoryDisplay();
    });

    // AK2: server broadcasts the new story order to all clients
    connection.on('StoriesReordered', (orderedIds) => {
        const lookup = Object.fromEntries(roomState.stories.map(s => [s.id, s]));
        const reordered = orderedIds.filter(id => lookup[id]).map(id => lookup[id]);
        roomState.stories.forEach(s => { if (!orderedIds.includes(s.id)) reordered.push(s); });
        roomState.stories = reordered;
        renderStories();
    });

    connection.on('StoryCompleted', (storyId, estimate) => {
        const s = roomState.stories.find(s => s.id === storyId);
        if (s) { s.isCompleted = true; s.finalEstimate = estimate; renderStories(); }
        // F11/P2 — a story that just landed unanimously on an unpinned value is the anchor
        // the deck is missing; offer it once, to the host only.
        _renderReferenceDeck();
        if (s && roomState.history[0] && roomState.history[0].wasUnanimous) _maybeSuggestAnchor(s);
        _updateSprintDashboard();
        // If all stories are now complete, save this session's velocity
        const allDone = roomState.stories.length > 0
            && roomState.stories.every(function(st) { return st.isCompleted; });
        if (allDone && typeof saveSessionSummary === 'function') saveSessionSummary();
    });

    connection.on('AutoRevealToggled', (enabled) => {
        roomState.autoReveal = enabled;
        document.getElementById('autoRevealCheck').checked = enabled;
    });

    // N3: room-level reveal ordering
    connection.on('RevealOrderingToggled', (enabled) => {
        roomState.revealMajorityFirst = enabled;
        var rmfChk = document.getElementById('revealMajorityCheck');
        if (rmfChk) rmfChk.checked = enabled;
    });

    // Count-up timer: room-level mode + shared manual timer
    connection.on('TimerModeChanged', (mode, timer) => acApplyTimerMode(mode, timer));
    connection.on('ManualTimerChanged', (timer) => acApplyManualTimer(timer));

    connection.on('EstimateSetChanged', (setName, values) => {
        roomState.estimateSet = setName;
        currentEstimateValues = values;
        selectedVote = null;
        document.getElementById('estimateSetSelect').value = setName;
        document.getElementById('customEstimatesDiv').style.display = setName === 'custom' ? 'block' : 'none';
        renderCards();
    });

    connection.on('ChatReceived', (name, message, timestamp) => {
        appendChat(name, message, timestamp);
    });

    connection.on('TimerStarted', (seconds, startedBy) => {
        startLocalTimer(seconds);
        appendChat('System', `${startedBy} started a ${seconds}s timer`, null);
        // Start audio immediately if timer is at or below trigger point
        if (typeof getTimerAudioSettings === 'function') {
            const _ta = getTimerAudioSettings();
            if (seconds <= (_ta.triggerAt || 10) && typeof startTimerAudio === 'function') {
                startTimerAudio(seconds);
            }
        }
    });

    connection.on('TimerStopped', () => {
        stopLocalTimer();
        if (typeof stopTimerAudio === 'function') stopTimerAudio();
    });

    connection.on('AvatarUpdated', (connectionId, avatarData) => {
        const p = roomState.participants.find(p => p.connectionId === connectionId);
        if (p) { p.avatarData = avatarData; renderParticipants(); _syncRoomScene(); }
    });

    // Room scene visual config broadcast: host pushes on join + on any config change.
    // Non-hosts apply silently so everyone's room looks identical.
    connection.on('SceneConfigUpdated', (configJson) => {
        try {
            var patch = JSON.parse(configJson);
            if (window.RoomScene && RoomScene.updateConfig) RoomScene.updateConfig(patch, /*silent=*/true);
        } catch(e) { console.error('SceneConfigUpdated parse error', e); }
    });

    connection.on('VibeUpdated', (counts) => { renderVibeDisplay(counts); });
    connection.on('ReceiveReaction', (senderCid, emoji) => {
        _reactionFloatFromBadge(senderCid, emoji);
        if (window.RS3D && RS3D.showEmote) RS3D.showEmote(senderCid, emoji);   // spatial emote over avatar
    });
    connection.on('SoundTriggered', (soundId, senderName) => {
        const sr = _getSoundReceiveSettings();
        if (sr.receive !== false) {
            _playSoundLocal(soundId);
        } else if (sr.subtitle !== false) {
            _showSoundSubtitle(soundId, senderName || 'Someone');
        }
    });
    connection.on('CustomSoundTriggered', (base64Data, senderName, label) => {
        const sr = _getSoundReceiveSettings();
        if (sr.receive !== false) {
            try { new Audio(base64Data).play().catch(() => {}); } catch(e) {}
        } else if (sr.subtitle !== false) {
            _showSoundSubtitle('custom:' + (label || 'Custom'), senderName || 'Someone');
        }
    });
    connection.on('ConfidenceCast', (connectionId, level) => {
        const p = roomState.participants.find(p => p.connectionId === connectionId);
        if (p) { p.confidence = level; renderParticipants(); }
    });

    // ── Room Scene: chair-claim sync ──────────────────────────────────────
    connection.on('ChairClaimed', (idx, name, color, cid) => {
        if (window.RS3D && RS3D.applyClaim) RS3D.applyClaim(idx, name, color, cid);
    });
    connection.on('ChairReleased', (idx) => {
        if (window.RS3D && RS3D.applyRelease) RS3D.applyRelease(idx);
    });
    connection.on('ChairClaimFailed', (idx, winnerName) => {
        if (window.RS3D && RS3D.claimFailed) RS3D.claimFailed(idx, winnerName);
    });
    connection.on('RoomLayoutChanged', (layoutJson) => {
        if (window.RS3D && RS3D.applyRemoteLayout) RS3D.applyRemoteLayout(layoutJson);
    });
    connection.on('ChairPositionsChanged', (json) => {
        if (window.RS3D && RS3D.applyChairPositions) RS3D.applyChairPositions(json);
    });
    connection.on('DecorPositionsChanged', (json) => {
        if (window.RS3D && RS3D.applyDecorPositions) RS3D.applyDecorPositions(json);
    });
    // Spatial presence: peers roaming the room
    connection.on('AvatarMoved', (cid, x, z, yaw, pose) => {
        if (window.RS3D && RS3D.applyAvatarMove) RS3D.applyAvatarMove(cid, x, z, yaw, pose);
    });
    connection.on('AvatarStopped', (cid) => {
        if (window.RS3D && RS3D.applyAvatarStop) RS3D.applyAvatarStop(cid);
    });
    // AQ5: whiteboard sync
    connection.on('WhiteboardStroke', (strokeJson) => {
        if (window.Whiteboard && Whiteboard.onStroke) Whiteboard.onStroke(strokeJson);
    });
    connection.on('WhiteboardCleared', () => {
        if (window.Whiteboard && Whiteboard.onClear) Whiteboard.onClear();
    });
    // Five Letters sync
    connection.on('FiveLettersGuessResult', (word, feedback, solved, failed, attempts, maxGuesses) => {
        if (window.FiveLetters && FiveLetters.onGuessResult) FiveLetters.onGuessResult(word, feedback, solved, failed, attempts, maxGuesses);
    });
    connection.on('FiveLettersGuessRejected', (guess) => {
        if (window.FiveLetters && FiveLetters.onGuessRejected) FiveLetters.onGuessRejected(guess);
    });
    connection.on('FiveLettersStatusUpdate', (update) => {
        if (window.FiveLetters && FiveLetters.onStatusUpdate) FiveLetters.onStatusUpdate(update);
    });
    // Somebody in the room just locked in today's settings for one of the games. Cache them on
    // roomState (so any setup form still on screen stops offering to configure it) and let the
    // game's own module switch from its setup panel to the puzzle. The game's *Reset event
    // follows immediately with the new puzzle's shape.
    connection.on('GameConfigured', (game, settings) => {
        if (window.GameSettings && GameSettings.applyConfigured) GameSettings.applyConfigured(game, settings);
        var mod = {
            fiveletters: window.FiveLetters, crossword: window.Crossword, hangman: window.Hangman,
            wordsearch: window.WordSearch, letterhive: window.LetterHive,
            jumble: window.Jumble, acrostic: window.Acrostic, fourgroups: window.FourGroups
        }[game];
        if (mod && mod.onConfigured) mod.onConfigured(settings);
    });
    connection.on('FiveLettersReset', (wordLength) => {
        if (window.FiveLetters && FiveLetters.onReset) FiveLetters.onReset(wordLength);
    });
    // Crossword sync
    connection.on('CrosswordCellFilled', (row, col, letter, correct) => {
        if (window.Crossword && Crossword.onCellFilled) Crossword.onCellFilled(row, col, letter, correct);
    });
    connection.on('CrosswordSolved', () => {
        if (window.Crossword && Crossword.onSolved) Crossword.onSolved();
    });
    connection.on('CrosswordReset', (puzzleId, layout) => {
        if (window.Crossword && Crossword.onReset) Crossword.onReset(puzzleId, layout);
    });
    connection.on('CrosswordModeChanged', (mode) => {
        if (window.Crossword && Crossword.onModeChanged) Crossword.onModeChanged(mode);
    });
    // Hangman sync
    connection.on('HangmanLetterGuessed', (letter, correct, wrongCount, solved, failed, guesserName, masked) => {
        if (window.Hangman && Hangman.onLetterGuessed) Hangman.onLetterGuessed(letter, correct, wrongCount, solved, failed, guesserName, masked);
    });
    connection.on('HangmanReset', (wordLength, clue, maxWrong) => {
        if (window.Hangman && Hangman.onReset) Hangman.onReset(wordLength, clue, maxWrong);
    });
    connection.on('HangmanModeChanged', (mode) => {
        if (window.Hangman && Hangman.onModeChanged) Hangman.onModeChanged(mode);
    });
    // Word Search sync
    connection.on('WordSearchWordFound', (word, startRow, startCol, endRow, endCol, foundByName) => {
        if (window.WordSearch && WordSearch.onWordFound) WordSearch.onWordFound(word, startRow, startCol, endRow, endCol, foundByName);
    });
    connection.on('WordSearchReset', (puzzleId, gridRows, words) => {
        if (window.WordSearch && WordSearch.onReset) WordSearch.onReset(puzzleId, gridRows, words);
    });
    connection.on('WordSearchModeChanged', (mode) => {
        if (window.WordSearch && WordSearch.onModeChanged) WordSearch.onModeChanged(mode);
    });
    // Letter Hive sync
    connection.on('LetterHiveSubmitResult', (valid, word, scoreGain, isPangram, alreadyFound) => {
        if (window.LetterHive && LetterHive.onSubmitResult) LetterHive.onSubmitResult(valid, word, scoreGain, isPangram, alreadyFound);
    });
    connection.on('LetterHiveStatusUpdate', (update) => {
        if (window.LetterHive && LetterHive.onStatusUpdate) LetterHive.onStatusUpdate(update);
    });
    connection.on('LetterHiveReset', (puzzleId, letters) => {
        if (window.LetterHive && LetterHive.onReset) LetterHive.onReset(puzzleId, letters);
    });
    connection.on('LetterHiveModeChanged', (mode) => {
        if (window.LetterHive && LetterHive.onModeChanged) LetterHive.onModeChanged(mode);
    });
    connection.on('LetterHiveSharedFound', (word, scoreGain, isPangram, foundByName, totalScore, wordCount) => {
        if (window.LetterHive && LetterHive.onSharedFound) LetterHive.onSharedFound(word, scoreGain, isPangram, foundByName, totalScore, wordCount);
    });
    // Jumble sync
    connection.on('JumbleWordGuessResult', (index, correct, word, markedIndex) => {
        if (window.Jumble && Jumble.onWordGuessResult) Jumble.onWordGuessResult(index, correct, word, markedIndex);
    });
    connection.on('JumbleFinalGuessResult', (correct) => {
        if (window.Jumble && Jumble.onFinalGuessResult) Jumble.onFinalGuessResult(correct);
    });
    connection.on('JumbleStatusUpdate', (update) => {
        if (window.Jumble && Jumble.onStatusUpdate) Jumble.onStatusUpdate(update);
    });
    connection.on('JumbleReset', (scrambled, markedIndex) => {
        if (window.Jumble && Jumble.onReset) Jumble.onReset(scrambled, markedIndex);
    });
    connection.on('JumbleModeChanged', (mode) => {
        if (window.Jumble && Jumble.onModeChanged) Jumble.onModeChanged(mode);
    });
    // Acrostic sync
    connection.on('AcrosticCellFilled', (position, letter, correct) => {
        if (window.Acrostic && Acrostic.onCellFilled) Acrostic.onCellFilled(position, letter, correct);
    });
    connection.on('AcrosticSolved', () => {
        if (window.Acrostic && Acrostic.onSolved) Acrostic.onSolved();
    });
    connection.on('AcrosticReset', (puzzleId, layout) => {
        if (window.Acrostic && Acrostic.onReset) Acrostic.onReset(puzzleId, layout);
    });
    connection.on('AcrosticModeChanged', (mode) => {
        if (window.Acrostic && Acrostic.onModeChanged) Acrostic.onModeChanged(mode);
    });
    // Leaderboard sync
    connection.on('LeaderboardResult', (game, range, ranked) => {
        if (window.Leaderboard && Leaderboard.onResult) Leaderboard.onResult(game, range, ranked);
    });
    connection.on('DailyBadgesUpdate', (badges) => {
        _applyDailyBadges(badges || {});
        if (window.Leaderboard && Leaderboard.onBadgesUpdate) Leaderboard.onBadgesUpdate(badges);
    });
    // AP1: room icon
    connection.on('RoomIconChanged', (icon) => { _applyRoomIcon(icon); });

    // Four Groups (the eighth game)
    connection.on('FourGroupsResult', (name, payload) => {
        if (window.FourGroups && FourGroups.onResult) FourGroups.onResult(name, payload);
    });
    connection.on('FourGroupsStatusUpdate', (status) => {
        if (window.FourGroups && FourGroups.onStatusUpdate) FourGroups.onStatusUpdate(status);
    });
    connection.on('FourGroupsReset', (puzzleId, words, mistakesAllowed) => {
        if (window.FourGroups && FourGroups.onReset) FourGroups.onReset(puzzleId, words, mistakesAllowed);
    });
    connection.on('FourGroupsModeChanged', (mode) => {
        if (window.FourGroups && FourGroups.onModeChanged) FourGroups.onModeChanged(mode);
    });

    // ============================================================
    // Feature 11 — Ceremony Suite
    // ============================================================

    // P1 — the durable round record. Arrives immediately after VotesRevealed, carrying the
    // id the browser-only extras (vote order, flip counts) get filed under.
    connection.on('SessionRoundRecorded', (round) => {
        if (!round) return;
        if (_pendingRoundExtras) {
            _roundExtras[round.id] = _pendingRoundExtras;
            _pendingRoundExtras = null;
            _saveRoundExtras();
        }
        roomState.sessionRounds = (roomState.sessionRounds || []).filter(r => r.id !== round.id);
        roomState.sessionRounds.push(round);
        _rebuildHistory();
        if (window.SessionRecap && SessionRecap.refresh) SessionRecap.refresh();
    });

    // P2 — calibration anchors
    connection.on('ReferenceStoriesUpdated', (ids) => {
        roomState.referenceStoryIds = ids || [];
        _renderReferenceDeck();
    });

    // P3 — absentee pre-votes for the story on the table
    connection.on('ProxyVotesUpdated', (storyId, proxies) => {
        if (storyId !== roomState.currentStoryId) return;
        roomState.proxyVotes = proxies || [];
        _renderProxyVotes();
        renderParticipants();
    });
    connection.on('CountProxyVotesUpdated', (enabled) => {
        roomState.countProxyVotes = enabled === true;
        _syncCountProxyVotesToggle();
        _renderProxyVotes();
    });

    // P4 — retro. The board is rendered per-viewer server-side (Collect hides other people's
    // notes, Vote hides other people's dots), so this is a whole-board push, not a delta —
    // except RetroNoteMoved, which is a genuine delta because a drag fires continuously.
    connection.on('RetroUpdated', (board, archive) => {
        if (window.Retro && Retro.onUpdated) Retro.onUpdated(board, archive);
        if (window.Pet && Pet.react) Pet.react('retro');
    });
    connection.on('RetroPhaseChanged', (phase) => {
        if (window.Retro && Retro.onPhaseChanged) Retro.onPhaseChanged(phase);
    });
    connection.on('RetroNoteMoved', (delta) => {
        if (window.Retro && Retro.onNoteMoved) Retro.onNoteMoved(delta);
    });
    connection.on('RetroJiraResult', (actionId, ok, message, key, url) => {
        if (window.Retro && Retro.onJiraResult) Retro.onJiraResult(actionId, ok, message, key, url);
    });

    // P5 — standup
    connection.on('StandupUpdated', (payload) => {
        if (window.Standup && Standup.onUpdated) Standup.onUpdated(payload);
    });
    connection.on('StandupFinished', () => {
        if (window.Standup && Standup.onFinished) Standup.onFinished();
    });

    // P7 — prediction pool. The count is all anybody sees before the reveal; who called what
    // stays server-side until PredictionsResolved, for the same anchoring reason votes do.
    connection.on('PredictionAccepted', (value) => {
        roomState.myPrediction = value || null;
        _renderPredictionPanel();
    });
    connection.on('PredictionCountUpdated', (count) => {
        roomState.predictionCount = count || 0;
        _renderPredictionPanel();
    });
    connection.on('PredictionsResolved', (result) => {
        if (!result) return;
        roomState.myPrediction = null;
        roomState.predictionCount = 0;
        roomState.predictionScores = result.scores || [];
        _showPredictionResult(result);
        _renderPredictionPanel();
    });

    // P8 — team pet
    connection.on('PetUpdated', (pet, note) => {
        if (window.Pet && Pet.onUpdated) Pet.onUpdated(pet, note);
    });
    connection.on('PetEnabledUpdated', (enabled, pet) => {
        if (window.Pet && Pet.onEnabledUpdated) Pet.onEnabledUpdated(enabled, pet);
    });

    connection.onreconnected(() => {
        myConnectionId = connection.connectionId;
        if (window.ROOM_CONFIG) ROOM_CONFIG.connectionId = myConnectionId;
        const _rPin = sessionStorage.getItem('es_roomPin_' + ROOM_CONFIG.roomName) || null;
        _pendingResyncCheck = _connWasDown;
        _connWasDown = false;
        document.body.classList.remove('conn-lost');
        _showConnBanner('reconnected', '✓ Reconnected');
        setTimeout(_hideConnBanner, 3000);
        connection.invoke('JoinRoom', ROOM_CONFIG.roomName, ROOM_CONFIG.playerName, isObserver, _rPin, _participantKey());
    });

    connection.on('Error', (msg) => {
        if (msg === 'PIN_REQUIRED') {
            _pendingRoomName = ROOM_CONFIG.roomName;
            _pendingUserName = ROOM_CONFIG.playerName;
            _pendingIsObserver = isObserver;
            openPinModal(true);
            return;
        }
        console.error('Server error:', msg);
    });

    connection.on('RoomPinSet', (hasPin) => {
        roomState.hasPin = !!hasPin;
        const badge = document.getElementById('pinBadge');
        if (badge) badge.style.display = hasPin ? '' : 'none';
        const btn = document.getElementById('pinBtn');
        if (btn) btn.classList.toggle('btn-warning', hasPin);
    });

    // AD1 — Host transferred
    connection.on('HostChanged', (newHostId) => {
        roomState.hostConnectionId = newHostId;
        roomState.isHost = (newHostId === myConnectionId);
        _applyHostLockUI();
        if (roomState.isHost) _showToastAD('👑 You are now the room host', 'info');
    });

    // AD2 — Settings lock mode changed
    connection.on('SettingsLockChanged', (mode) => {
        roomState.settingsLockMode = mode;
        var sel = document.getElementById('settingsLockSelect');
        if (sel) sel.value = mode;
        _applyHostLockUI();
    });

    // AD3 — Host receives a setting-change request from a non-host
    connection.on('SettingChangeRequested', (requestId, requesterName, settingKey, valueJson) => {
        var labelMap = { autoReveal:'Auto Reveal', ghostMode:'Ghost Mode', revealMajorityFirst:'Reveal Ordering', timerMode:'Count-up Timer Mode', estimateSet:'Estimate Set' };
        var label = labelMap[settingKey] || settingKey;
        _showHostApprovalToast(requestId, requesterName, label);
    });

    // AD3 — Requester receives result of their request
    connection.on('SettingChangeResolved', (requestId, approved, settingKey) => {
        _showToastAD(approved ? '✅ Setting change approved by host' : '❌ Setting change denied by host', approved ? 'success' : 'danger');
    });

    // AD5 — Private message received
    connection.on('PrivateMessageReceived', (senderName, message, timestamp) => {
        _showPrivateMessageToast(senderName, message);
    });

    // AD6 — Private emoji reaction received. senderCid lets this float above the sender's
    // badge like a room-wide reaction, instead of floating anonymously mid-screen (the old
    // handler only received the name, which _reactionFloatFromBadge doesn't use).
    connection.on('PrivateReactionReceived', (senderName, emoji, senderCid) => {
        _reactionFloatFromBadge(senderCid, emoji);
    });

    // Remove-user flow
    connection.on('LeaveRequested', (requestId, requesterName, timeoutSeconds) => {
        _showLeaveRequestDialog(requestId, requesterName, timeoutSeconds);
    });
    connection.on('LeaveRequestSent', (targetName) => {
        _showToastAD('🚪 Asked ' + targetName + ' if they\'re still here', 'info');
    });
    connection.on('LeaveDeclined', (targetName) => {
        _showToastAD('✋ ' + targetName + ' is staying', 'info');
    });
    connection.on('LeaveRequestExpired', () => { _closeLeaveRequestDialog(); });
    connection.on('LeaveTimeoutChanged', (seconds) => {
        roomState.leaveRequestTimeoutSeconds = seconds;
        _syncLeaveTimeoutSelect();
    });
    connection.on('RemovedFromRoom', (reason) => { _handleRemovedFromRoom(reason); });
}

// ============================================================
// UI Rendering
// ============================================================
function renderCards() {
    const container = document.getElementById('cardContainer');
    container.innerHTML = '';
    const meIsGhost = roomState.participants.some(p => p.connectionId === connection?.connectionId && p.isGhost);
    const cantVote = isObserver || meIsGhost;
    const values = skipVoteEnabled ? [...currentEstimateValues, '🚫'] : currentEstimateValues;
    values.forEach((val, idx) => {
        const card = document.createElement('div');
        card.className = 'poker-card' + (selectedVote === val ? ' selected' : '') + (cantVote ? ' disabled' : '');
        card.setAttribute('data-value', val);
        card.textContent = val;
        // AK: include keyboard shortcut in hover tooltip
        let shortcutHint = '';
        if (!cantVote) {
            if (idx < 9)         shortcutHint = ` — press ${idx + 1}`;
            else if (val === '☕') shortcutHint = ' — press C or 0';
            else if (val === '?') shortcutHint = ' — press Q';
            else if (val === '🚫') shortcutHint = ' — press −';
        }
        card.title = meIsGhost ? '👻 Ghosts cannot vote' : `Vote: ${val}${shortcutHint}`;
        if (!cantVote) {
            card.onclick = () => castVote(val);
        }
        container.appendChild(card);
    });
    _updateKeyboardLegend();
}

function renderParticipants() {
    const container = document.getElementById('participantsContainer');
    container.innerHTML = '';
    roomState.participants.forEach(p => {
        const isMe = p.connectionId === connection.connectionId;
        const div = document.createElement('div');
        div.className = 'participant-badge' +
            (p.hasVoted ? ' voted' : '') +
            (p.isObserver ? ' observer' : '') +
            (p.isGhost ? ' ghost' : '') +
            (isMe ? ' me' : '');
        if (_esConsensusStreak >= 3) div.classList.add('streak-active');
        div.dataset.connectionId = p.connectionId;

        let voteDisplay = '';
        if (p.isGhost) {
            voteDisplay = '<span class="vote-waiting">👻</span>';
        } else if (p.isObserver) {
            voteDisplay = '<span class="vote-waiting">👁️</span>';
        } else if (roomState.votesRevealed && p.vote) {
            voteDisplay = `<span class="participant-vote">${escHtml(p.vote)}</span>`;
        } else if (p.hasVoted) {
            voteDisplay = '<span class="vote-hidden">✓</span>';
        } else {
            voteDisplay = '<span class="vote-waiting">?</span>';
        }

        div.innerHTML = `
            <span class="participant-name" title="${escHtml(p.name)}">${escHtml(p.name)}${isMe ? ' (you)' : ''}</span>
            ${voteDisplay}
        `;

        if (typeof renderAvatar === 'function') {
            const avatarEl = renderAvatar(p.avatarData, p.name, 32);
            if (p.isObserver)      avatarEl.classList.add('av-observer');
            else if (p.hasVoted)   avatarEl.classList.add('av-voted');
            else                   avatarEl.classList.add('av-not-voted');
            if (isMe)              avatarEl.classList.add('av-me');
            const myBadges = _dailyBadgesCache[p.name];
            if (myBadges && myBadges.length) {
                const badgeWrap = document.createElement('span');
                badgeWrap.className = 'av-badges';
                badgeWrap.style.cssText = 'position:absolute;top:-4px;right:-4px;font-size:0.7rem;line-height:1;' +
                    'display:flex;gap:1px;pointer-events:none;';
                badgeWrap.title = myBadges.join(', ');
                badgeWrap.textContent = myBadges.map(b => _BADGE_ICON[b.split('-')[0]] || '').join('');
                avatarEl.style.position = avatarEl.style.position || 'relative';
                avatarEl.appendChild(badgeWrap);
            }
            div.prepend(avatarEl);
        }

        // AD1 — Host crown
        if (p.connectionId === roomState.hostConnectionId) {
            div.classList.add('is-host');
        }

        // AD6 — Right-click context menu
        div.addEventListener('contextmenu', function(e) {
            _showParticipantContextMenu(e, p.connectionId, p.name);
        });

        container.appendChild(div);

        if (roomState.votesRevealed && _roundVoteOrder.length > 0
                && (typeof getCelebrationSettings !== 'function' || getCelebrationSettings().revealSpeedBadges !== false)) {
            const firstId = _roundVoteOrder[0];
            const lastId  = _roundVoteOrder[_roundVoteOrder.length - 1];
            if (p.connectionId === firstId) {
                const speedBadge = document.createElement('span');
                speedBadge.className = 'speed-badge speed-first';
                speedBadge.textContent = '⚡';
                speedBadge.title = 'First to vote';
                div.appendChild(speedBadge);
            } else if (p.connectionId === lastId && _roundVoteOrder.length > 1) {
                const speedBadge = document.createElement('span');
                speedBadge.className = 'speed-badge speed-last';
                speedBadge.textContent = '🐢';
                speedBadge.title = 'Last to vote';
                div.appendChild(speedBadge);
            }
        }

        if (roomState.votesRevealed && p.confidence) {
            const confEl = document.createElement('span');
            confEl.className = 'confidence-stars';
            confEl.title = 'Confidence: ' + p.confidence + '/5';
            confEl.textContent = '★'.repeat(p.confidence) + '☆'.repeat(5 - p.confidence);
            div.appendChild(confEl);
        }
    });
    _syncRoomScene();
}

function renderStories() {
    const list = document.getElementById('storiesList');
    list.innerHTML = '';
    roomState.stories.forEach(s => {
        const div = document.createElement('div');
        div.className = 'story-item' +
            (s.id === roomState.currentStoryId ? ' active' : '') +
            (s.isCompleted ? ' completed' : '');

        const _typeMap = {
            'Story':    { color: '#0052cc', bg: '#deebff' }, 'Bug':  { color: '#bf2600', bg: '#ffebe6' },
            'Task':     { color: '#344563', bg: '#ebecf0' }, 'Spike':{ color: '#5243aa', bg: '#eae6ff' },
            'Sub-task': { color: '#0052cc', bg: '#e3fcef' }, 'Epic': { color: '#6554c0', bg: '#eae6ff' }
        };
        const _ti = s.issueType && _typeMap[s.issueType];
        const typeChip = s.issueType
            ? `<span class="jira-type-chip" style="background:${_ti ? _ti.bg : '#ebecf0'};color:${_ti ? _ti.color : '#344563'};">${escHtml(s.issueType)}</span>`
            : '';
        const jiraBadge = s.jiraKey
            ? `${typeChip}<a class="jira-key-badge" href="${escHtml(EstimationDom.httpsLink(s.jiraUrl) || '#')}" target="_blank" rel="noopener"
                  title="Open in Jira">${escHtml(s.jiraKey)} ↗</a><span id="jira-wb-${escHtml(s.jiraKey)}" class="jira-wb-icon" title="Write estimate to Jira"></span>`
            : '';
        const gitHubUrl = EstimationDom.httpsLink(s.gitHubIssueUrl);
        const gitHubBadge = gitHubUrl
            ? `<a class="jira-key-badge" href="${escHtml(gitHubUrl)}" target="_blank" rel="noopener" title="Open in GitHub">GitHub ↗</a>`
            : '';
        const _descTooltip = s.description
            ? ` title="${escHtml(s.description.substring(0, 200).replace(/\n/g, ' '))}"`
            : '';
        const displayTitle = s.jiraKey
            ? escHtml(s.title.replace(`[${s.jiraKey}] `, ''))
            : escHtml(s.title);
        const hasNote = s.notes && s.notes.trim().length > 0;
        const noteBtnClass = hasNote ? 'btn-warning' : 'btn-outline-secondary';
        // AK2: drag handle + draggable
        div.draggable = true;
        div.dataset.storyId = s.id;
        div.innerHTML = `
            <div class="story-row-main d-flex align-items-start gap-1">
                <span class="story-drag-handle" title="Drag to reorder">⠿</span>
                <div class="story-text flex-grow-1 min-w-0">
                    <span class="story-item-title"${_descTooltip || ` title="${escHtml(s.title)}"`}>${jiraBadge}${gitHubBadge}${displayTitle}</span>
                    ${s.isCompleted ? `<span class="story-item-estimate">${escHtml(s.finalEstimate || '')}</span>` : ''}
                    ${hasNote ? `<div class="story-notes-preview text-muted small">${escHtml(s.notes.substring(0, 80))}${s.notes.length > 80 ? '…' : ''}</div>` : ''}
                </div>
                <div class="story-item-actions flex-shrink-0">
                    <button class="btn btn-xs btn-sm ${noteBtnClass} story-note-btn py-0 px-1" style="font-size:0.7rem;" data-action-click="toggle-story-note" data-story="${escHtml(s.id)}" title="${hasNote ? 'Edit note' : 'Add note'}">📝</button>
                    ${!s.isCompleted ? `<button class="btn btn-xs btn-sm btn-outline-primary py-0 px-1" style="font-size:0.7rem;" data-action-click="select-story" data-story="${escHtml(s.id)}" title="Set as current story">▶</button>` : ''}
                    <button class="btn btn-xs btn-sm btn-outline-danger py-0 px-1" style="font-size:0.7rem;" data-action-click="delete-story" data-story="${escHtml(s.id)}" title="Delete story">✕</button>
                </div>
            </div>
            <div class="story-notes-area" id="noteArea_${s.id}" style="display:none;">
                <textarea class="form-control form-control-sm" rows="3" placeholder="Add notes for this story…" data-action-blur="save-story-note" data-story="${escHtml(s.id)}">${escHtml(s.notes || '')}</textarea>
            </div>
        `;
        // AK2: drag events
        div.addEventListener('dragstart', _storyDragStart);
        div.addEventListener('dragover',  _storyDragOver);
        div.addEventListener('drop',      _storyDrop);
        div.addEventListener('dragend',   _storyDragEnd);
        list.appendChild(div);
    });
    _updateSprintDashboard();
    // V2: set title when text overflows (narrow sidebar)
    list.querySelectorAll('.story-item-title').forEach(function(el) {
        if (el.scrollWidth > el.offsetWidth && !el.title) el.title = el.textContent.trim();
    });
}

// AK2: drag-and-drop reorder helpers
var _dragSrcId = null;
function _storyDragStart(e) {
    _dragSrcId = this.dataset.storyId;
    this.classList.add('story-dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', _dragSrcId);
}
function _storyDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    var over = this;
    document.querySelectorAll('.story-item').forEach(function(el) { el.classList.remove('story-drop-target'); });
    if (over.dataset.storyId !== _dragSrcId) over.classList.add('story-drop-target');
}
function _storyDrop(e) {
    e.preventDefault();
    var targetId = this.dataset.storyId;
    if (!_dragSrcId || _dragSrcId === targetId) return;
    // Reorder in local roomState immediately for snappy feel
    var stories = roomState.stories;
    var srcIdx = stories.findIndex(function(s){ return s.id === _dragSrcId; });
    var tgtIdx = stories.findIndex(function(s){ return s.id === targetId; });
    if (srcIdx < 0 || tgtIdx < 0) return;
    var moved = stories.splice(srcIdx, 1)[0];
    stories.splice(tgtIdx, 0, moved);
    renderStories();
    // Broadcast the new order to all participants
    var orderedIds = stories.map(function(s){ return s.id; });
    connection.invoke('ReorderStories', orderedIds).catch(function(err){ console.error('ReorderStories failed', err); });
}
function _storyDragEnd() {
    document.querySelectorAll('.story-item').forEach(function(el) {
        el.classList.remove('story-dragging', 'story-drop-target');
    });
    _dragSrcId = null;
}

function _updateSprintDashboard() {
    var dash = document.getElementById('sprintDashboard');
    if (!dash) return;
    var completed = (roomState.stories || []).filter(function(s) { return s.isCompleted && s.finalEstimate; });
    var numeric = completed.map(function(s) { return parseFloat(s.finalEstimate); }).filter(function(v) { return !isNaN(v); });
    dash.style.display = completed.length > 0 ? '' : 'none';

    var totalEl = document.getElementById('sprintTotal');
    if (totalEl) totalEl.textContent = numeric.reduce(function(a,b){return a+b;}, 0) + ' pts';

    var spark = document.getElementById('sprintSparkline');
    if (spark) {
        if (numeric.length >= 2) {
            var max = Math.max.apply(null, numeric);
            var w = spark.offsetWidth || 160;
            var h = 28;
            var step = w / Math.max(numeric.length - 1, 1);
            var pts = numeric.map(function(v,i) {
                return (i * step).toFixed(1) + ',' + (h - 2 - (max > 0 ? (v / max) * (h - 6) : 0)).toFixed(1);
            }).join(' ');
            var dots = numeric.map(function(v,i) {
                var cx = (i * step).toFixed(1);
                var cy = (h - 2 - (max > 0 ? (v / max) * (h - 6) : 0)).toFixed(1);
                return '<circle cx="' + cx + '" cy="' + cy + '" r="3" fill="var(--accent,#0d6efd)"/>';
            }).join('');
            spark.innerHTML = '<svg width="100%" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">'
                + '<polyline points="' + pts + '" fill="none" stroke="var(--accent,#0d6efd)" stroke-width="1.8"/>'
                + dots + '</svg>';
        } else {
            spark.innerHTML = '';
        }
    }

    var hist = typeof _getVelocityHistory === 'function' ? _getVelocityHistory() : [];
    var velWrap = document.getElementById('sprintVelocityWrap');
    var velChart = document.getElementById('sprintVelocityChart');
    if (velWrap && velChart && hist.length >= 2) {
        velWrap.style.display = '';
        var max2 = Math.max.apply(null, hist.map(function(entry){return entry.pts;}));
        var w2 = velChart.offsetWidth || 160;
        var h2 = 22;
        var step2 = w2 / Math.max(hist.length - 1, 1);
        var pts2 = hist.map(function(entry, i) {
            return (i * step2).toFixed(1) + ',' + (h2 - 2 - (max2 > 0 ? (entry.pts / max2) * (h2 - 4) : 0)).toFixed(1);
        }).join(' ');
        velChart.innerHTML = '<svg width="100%" height="' + h2 + '" viewBox="0 0 ' + w2 + ' ' + h2 + '" preserveAspectRatio="none">'
            + '<polyline points="' + pts2 + '" fill="none" stroke="var(--text-secondary,#888)" stroke-width="1.4" stroke-dasharray="3,2"/>'
            + '</svg>';
    } else if (velWrap) {
        velWrap.style.display = 'none';
    }
}

function updateCurrentStoryDisplay() {
    const el = document.getElementById('currentStoryDisplay');
    if (roomState.currentStoryId) {
        const story = roomState.stories.find(s => s.id === roomState.currentStoryId);
        el.textContent = story ? story.title : 'No story selected';
        if (story) {
            const prefix = story.jiraKey ? story.jiraKey + ' — ' : '';
            const title = (story.title || '').replace(/^\[.*?\]\s*/, '').substring(0, 45);
            document.title = prefix + title + ' | EstimationStation';
        }
    } else {
        el.textContent = 'No story selected';
        document.title = 'EstimationStation';
    }
    _updateCurrentStoryNote();
    _syncRoomScene();
}

function _updateCurrentStoryNote() {
    const banner = document.getElementById('currentStoryNote');
    if (!banner) return;
    if (roomState.currentStoryId) {
        const story = roomState.stories.find(s => s.id === roomState.currentStoryId);
        if (story && story.notes && story.notes.trim()) {
            banner.textContent = '📝 ' + story.notes.trim();
            banner.style.display = '';
            return;
        }
    }
    banner.style.display = 'none';
}

function _toggleStoryNote(storyId) {
    const area = document.getElementById('noteArea_' + storyId);
    if (!area) return;
    const isOpen = area.style.display !== 'none';
    area.style.display = isOpen ? 'none' : '';
    if (!isOpen) {
        const ta = area.querySelector('textarea');
        if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    }
}

function updateStoryNotes(storyId, notes) {
    const story = (roomState.stories || []).find(s => s.id === storyId);
    if (story) story.notes = notes;
    if (connection && connection.state === 'Connected') {
        connection.invoke('UpdateStoryNotes', storyId, notes || null).catch(console.error);
    }
}

function _updateAcceptBtnLabel(val) {
    var btn = document.getElementById('acceptEstimateBtn');
    var valSpan = document.getElementById('acceptEstimateValue');
    if (!btn) return;
    var v = (val || '').trim();
    btn.childNodes[0].textContent = v ? '✅ Override to ' + v + ' & Add to Story ' : '✅ Accept & Add to Story ';
    if (valSpan) valSpan.textContent = '';
}
window._updateAcceptBtnLabel = _updateAcceptBtnLabel;

async function acceptEstimate() {
    if (!roomState.currentStoryId) return;
    var overrideInput = document.getElementById('acceptEstimateInput');
    var override = overrideInput ? overrideInput.value.trim() : '';
    var avgEl = document.getElementById('statAverage');
    var estimate = override || (avgEl ? avgEl.textContent : '') || '';
    if (!estimate || estimate === '-') return;

    try {
        await connection.invoke('CompleteStory', roomState.currentStoryId, estimate);
    } catch(e) { console.error(e); return; }

    // Attempt Jira write-back if this story has a jiraKey
    const story = (roomState.stories || []).find(s => s.id === roomState.currentStoryId);
    if (story && story.jiraKey) {
        var jiraS = typeof getJiraSettings === 'function' ? getJiraSettings() : {};
        if (jiraS.domain && jiraS.email && jiraS.token) {
            connection.invoke('WriteJiraEstimate',
                jiraS.domain, jiraS.email, jiraS.token,
                story.jiraKey, estimate,
                jiraS.fieldId || 'customfield_10016'
            ).catch(console.error);
        }
    }
}

function togglePresentationMode() {
    if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(function() {});
        document.body.classList.add('presentation-mode');
    } else {
        document.exitFullscreen().catch(function() {});
        document.body.classList.remove('presentation-mode');
    }
}
document.addEventListener('fullscreenchange', function() {
    if (!document.fullscreenElement) document.body.classList.remove('presentation-mode');
});

function _openStoriesSheet() {
    var panel = document.getElementById('storiesPanel');
    var backdrop = document.getElementById('storiesPanelBackdrop');
    if (panel) panel.classList.add('mobile-visible');
    if (backdrop) backdrop.classList.add('visible');
    var button = document.getElementById('mobileStoriesBtn');
    button?.classList.add('active');
    button?.setAttribute('aria-expanded', 'true');
}
function _closeStoriesSheet() {
    var panel = document.getElementById('storiesPanel');
    var backdrop = document.getElementById('storiesPanelBackdrop');
    if (panel) panel.classList.remove('mobile-visible');
    if (backdrop) backdrop.classList.remove('visible');
    var button = document.getElementById('mobileStoriesBtn');
    button?.classList.remove('active');
    button?.setAttribute('aria-expanded', 'false');
}

(function() {
    var backdrop = document.getElementById('storiesPanelBackdrop');
    if (backdrop) backdrop.addEventListener('click', _closeStoriesSheet);
    const handle = document.getElementById('stories-sheet-handle');
    if (!handle) return;
    let drag;
    handle.addEventListener('pointerdown', event => {
        if (!event.isPrimary || !matchMedia('(max-width: 600px)').matches) return;
        drag = { id: event.pointerId, y: event.clientY };
        handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener('pointerup', event => {
        if (drag?.id === event.pointerId && event.clientY - drag.y > 42) _closeStoriesSheet();
        drag = null;
    });
    handle.addEventListener('pointercancel', () => { drag = null; });
    matchMedia('(max-width: 600px)').addEventListener('change', _closeStoriesSheet);
})();

(function() {
    var jiraDetails = document.getElementById('jiraImportDetails');
    if (jiraDetails) {
        jiraDetails.addEventListener('toggle', function() {
            if (jiraDetails.open) {
                var saved = typeof getJiraSettings === 'function' ? getJiraSettings() : {};
                var jqlEl = document.getElementById('jiraImportJql');
                if (jqlEl && !jqlEl.value && saved.jql) jqlEl.value = saved.jql;
            }
        });
    }
})();

function showStats(votes, stats, fresh = false) {
    const bar = document.getElementById('statsBar');
    bar.style.display = 'flex';

    // Populate accept button value
    const acceptVal = document.getElementById('acceptEstimateValue');
    const acceptInput = document.getElementById('acceptEstimateInput');
    if (acceptVal && stats && stats.average !== null) {
        acceptVal.textContent = '(' + stats.average + ')';
    } else if (acceptVal) {
        acceptVal.textContent = '';
    }
    if (acceptInput) acceptInput.value = '';

    if (stats) {
        document.getElementById('statAverage').textContent = stats.average !== null ? stats.average : '-';
        document.getElementById('statMin').textContent = stats.min !== null ? stats.min : '-';
        document.getElementById('statMax').textContent = stats.max !== null ? stats.max : '-';
        const badge = document.getElementById('consensusBadge');
        badge.style.display = stats.isConsensus ? 'inline-block' : 'none';
        if (fresh && stats.isConsensus && typeof triggerCelebration === 'function') {
            triggerCelebration();
        }
    } else {
        // Calculate locally if no stats provided
        const numericVotes = Object.values(votes)
            .filter(v => v && !isNaN(parseFloat(v.replace('½', '0.5'))))
            .map(v => parseFloat(v.replace('½', '0.5')));
        if (numericVotes.length > 0) {
            const avg = numericVotes.reduce((a, b) => a + b, 0) / numericVotes.length;
            const min = Math.min(...numericVotes);
            const max = Math.max(...numericVotes);
            const isConsensus = new Set(numericVotes).size === 1;
            document.getElementById('statAverage').textContent = Math.round(avg * 10) / 10;
            document.getElementById('statMin').textContent = min;
            document.getElementById('statMax').textContent = max;
            document.getElementById('consensusBadge').style.display = isConsensus ? 'inline-block' : 'none';
            if (fresh && isConsensus && typeof triggerCelebration === 'function') {
                triggerCelebration();
            }
        }
    }
    _renderVoteDistribution(votes);
    _renderHotColdMeter();
}

function _renderVoteDistribution(votes) {
    const el = document.getElementById('voteDistBar');
    if (!el) return;
    if (typeof getCelebrationSettings === 'function' && getCelebrationSettings().revealVoteDist === false) { el.style.display = 'none'; return; }
    const counts = {};
    Object.values(votes).filter(Boolean).forEach(v => { counts[v] = (counts[v] || 0) + 1; });
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    if (total === 0) { el.style.display = 'none'; return; }
    const sorted = Object.entries(counts).sort((a, b) => (parseFloat(a[0]) || 0) - (parseFloat(b[0]) || 0));
    const colors = ['#0d6efd','#198754','#ffc107','#dc3545','#6f42c1','#0dcaf0','#fd7e14'];
    const bars = sorted.map((kv, i) => {
        const pct = Math.round(kv[1] / total * 100);
        return '<div style="flex:' + kv[1] + ';background:' + colors[i % colors.length]
             + ';display:flex;align-items:center;justify-content:center;'
             + 'font-size:0.72rem;color:#fff;font-weight:700;min-width:24px;padding:0 4px;'
             + 'border-radius:3px;transition:flex 0.4s ease;" title="' + escHtml(kv[0]) + ': ' + kv[1]
             + ' vote' + (kv[1] !== 1 ? 's' : '') + '">'
             + escHtml(kv[0]) + '</div>';
    });
    el.innerHTML = '<div style="font-size:0.7rem;color:var(--text-secondary,#6c757d);margin-bottom:3px;">Vote spread</div>'
        + '<div style="display:flex;gap:3px;height:26px;border-radius:5px;overflow:hidden;">' + bars.join('') + '</div>';
    el.style.display = '';
}

function _renderHotColdMeter() {
    const el = document.getElementById('hotColdMeter');
    if (!el) return;
    if (typeof getCelebrationSettings === 'function' && getCelebrationSettings().revealHotCold === false) { el.style.display = 'none'; return; }
    if (roomState.history.length < 2) { el.style.display = 'none'; return; }
    const last = roomState.history.slice(0, Math.min(3, roomState.history.length));
    const consensusCount = last.filter(r => r.stats && r.stats.isConsensus).length;
    let icon, label, color;
    if (consensusCount === last.length)  { icon = '🔥'; label = 'ON FIRE';    color = '#ff6b35'; }
    else if (consensusCount === 0)       { icon = '❄️'; label = 'ICY';        color = '#4fc3f7'; }
    else                                 { icon = '🌡️'; label = 'WARMING UP'; color = '#ffd700'; }
    el.innerHTML = icon + ' <span style="font-weight:700;color:' + color + ';">' + label + '</span>'
        + ' <span style="font-size:0.7rem;opacity:0.55;">(last ' + last.length + ' rounds)</span>';
    el.style.display = '';
}

function appendChat(author, message, timestamp) {
    const container = document.getElementById('chatMessages');
    const timeStr = timestamp ? new Date(timestamp).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}) : '';
    const div = document.createElement('div');
    div.className = 'chat-message';
    const isSystem = author === 'System';
    div.innerHTML = `
        ${!isSystem ? `<span class="chat-author">${escHtml(author)}:</span>` : ''}
        <span class="chat-text" style="${isSystem ? 'background:none;color:var(--text-secondary);font-style:italic;font-size:0.8rem;' : ''}">${escHtml(message)}</span>
        ${timeStr ? `<span class="chat-time">${timeStr}</span>` : ''}
    `;
    container.appendChild(div);
    container.scrollTop = container.scrollHeight;
}

// ============================================================
// Hub Actions
// ============================================================
async function castVote(val) {
    if (isObserver) return;
    const meIsGhost = roomState.participants.some(p => p.connectionId === connection?.connectionId && p.isGhost);
    if (meIsGhost) return;
    const wasSelected = selectedVote === val;
    selectedVote = wasSelected ? null : val;
    renderCards();
    // AH6/AJ: card animation on the newly selected card — delegates to _applyCardAnim
    if (selectedVote !== null) {
        var selCard = document.querySelector('.poker-card.selected');
        if (typeof _applyCardAnim === 'function') _applyCardAnim(selCard);
    }
    if (selectedVote !== null) _qPlayVoteTick();  // Q1

    _ifConnected(function () {
        connection.invoke('CastVote', selectedVote).catch(function(e){ console.error(e); });
    });
}

async function revealVotes() {
    _ifConnected(function () {
        connection.invoke('RevealVotes').catch(function(e){ console.error(e); });
    });
}

async function toggleGhostMode() {
    await _invokeRoomSetting('ghostMode', String(!roomState.ghostModeEnabled),
        () => connection.invoke('ToggleGhostMode', !roomState.ghostModeEnabled));
}

function openPinModal(forJoin) {
    // Setting/clearing the PIN is host-only; the join-required prompt (forJoin) is for everyone.
    if (!forJoin && !roomState.isHost) { _showToastAD('🔒 Only the host can set the room PIN', 'warning'); return; }
    const modal = document.getElementById('pinModal');
    if (!modal) return;
    const titleEl = document.getElementById('pinModalTitle');
    const submitEl = document.getElementById('pinSubmitBtn');
    const msgEl = document.getElementById('pinModalMsg');
    const inp = document.getElementById('pinInput');
    if (forJoin) {
        if (titleEl) titleEl.textContent = '🔒 PIN Required';
        if (submitEl) { submitEl.textContent = 'Join'; submitEl.style.display = ''; }
        if (msgEl) { msgEl.textContent = 'This room has a PIN. Enter it to join.'; msgEl.style.display = ''; }
        if (inp) inp.oninput = null;
    } else {
        if (titleEl) titleEl.textContent = '🔒 Set Room PIN';
        if (msgEl) msgEl.style.display = 'none';
        // The primary button's meaning depends on whether a PIN exists and whether the box is empty:
        //   box not empty            -> Set PIN
        //   box empty + PIN exists    -> Clear PIN
        //   box empty + no PIN        -> Cancel (no-op)
        if (inp) inp.oninput = _updatePinSubmitLabel;
    }
    if (inp) inp.value = '';
    if (!forJoin) _updatePinSubmitLabel();

    // For the join-required prompt, dismissing the modal (X / Cancel / backdrop / Esc) without
    // entering the PIN means they can't join — send them back to the home page.
    _pinJoinPending = forJoin;
    if (forJoin) {
        modal.addEventListener('hidden.bs.modal', function _onPinHide() {
            modal.removeEventListener('hidden.bs.modal', _onPinHide);
            if (_pinJoinPending) window.location.href = '/';
        });
    }

    new bootstrap.Modal(modal).show();
    setTimeout(() => { if (inp) inp.focus(); }, 350);
}

function _updatePinSubmitLabel() {
    const submitEl = document.getElementById('pinSubmitBtn');
    if (!submitEl) return;
    const hasText = ((document.getElementById('pinInput')?.value) || '').trim().length > 0;
    if (hasText) {
        submitEl.textContent = 'Set PIN';
        submitEl.style.display = '';
    } else if (roomState.hasPin) {
        submitEl.textContent = 'Clear PIN';
        submitEl.style.display = '';
    } else {
        // No PIN and empty box — the footer Cancel button already covers this, so hide
        // the primary button rather than show a second "Cancel".
        submitEl.style.display = 'none';
    }
}

function submitPin() {
    const pin = (document.getElementById('pinInput')?.value || '').trim();
    _pinJoinPending = false; // submitting (Join/Set/Clear) — don't treat the ensuing hide as a cancel
    const pinModalEl = document.getElementById('pinModal');
    if (pinModalEl && pinModalEl.contains(document.activeElement)) document.activeElement.blur();
    const bsModal = bootstrap.Modal.getInstance(pinModalEl);
    if (bsModal) bsModal.hide();
    if (_pendingRoomName) {
        // Re-join after PIN prompt
        sessionStorage.setItem('es_roomPin_' + _pendingRoomName, pin);
        connection.invoke('JoinRoom', _pendingRoomName, _pendingUserName, _pendingIsObserver, pin, _participantKey()).catch(console.error);
        _pendingRoomName = null;
    } else if (pin) {
        connection.invoke('SetRoomPin', pin).catch(console.error);          // Set PIN
    } else if (roomState.hasPin) {
        connection.invoke('SetRoomPin', null).catch(console.error);         // Clear PIN
    }
    // else: no PIN and empty box -> Cancel, nothing to do
}

function _updateGhostToggleBtn() {
    var btn = document.getElementById('ghostToggleBtn');
    if (!btn) return;
    if (roomState.ghostModeEnabled) {
        btn.textContent = '👻 Ghost: On';
        btn.classList.remove('btn-outline-secondary');
        btn.classList.add('btn-secondary');
    } else {
        btn.textContent = '👻 Ghost: Off';
        btn.classList.remove('btn-secondary');
        btn.classList.add('btn-outline-secondary');
    }
}

function _showGhostInfoBar(enabled, name) {
    var existing = document.getElementById('ghost-info-bar');
    if (existing) existing.remove();
    var bar = document.createElement('div');
    bar.id = 'ghost-info-bar';
    bar.style.cssText = 'position:fixed;top:64px;left:50%;transform:translateX(-50%);' +
        'background:#6c757d;color:#fff;padding:6px 20px;border-radius:20px;font-size:0.85rem;' +
        'font-weight:600;z-index:9990;pointer-events:none;box-shadow:0 2px 8px rgba(0,0,0,0.2);';
    bar.textContent = '👻 Ghost mode ' + (enabled ? 'enabled' : 'disabled') + ' by ' + name;
    document.body.appendChild(bar);
    setTimeout(function() { if (bar.parentNode) bar.remove(); }, 4000);
}

function _renderCounterSpellButton(stats) {
    var bar = document.getElementById('counterSpellBar');
    if (!bar) return;
    var cs = typeof getCounterSpellSettings === 'function' ? getCounterSpellSettings() : {};
    if (!cs.enabled) { bar.style.display = 'none'; return; }
    if (!stats || !stats.shameParticipantId) { bar.style.display = 'none'; return; }
    var myId = connection && connection.connectionId;
    if (stats.shameParticipantId !== myId) { bar.style.display = 'none'; return; }
    var me = roomState.participants.find(p => p.connectionId === myId);
    if (me && me.counterUsed) { bar.style.display = 'none'; return; }
    bar.style.display = 'flex';
    bar.innerHTML = '<span style="font-size:0.85rem;">🪄 You\'re the outlier — retaliate!</span>' +
        '<button class="btn btn-sm btn-warning" data-action-click="cast-room-counter-spell">🐔 Cast Spell</button>';
}

function _hideCounterSpellButton() {
    var bar = document.getElementById('counterSpellBar');
    if (bar) bar.style.display = 'none';
}

function _showCounterSpellToast(casterName) {
    var existing = document.getElementById('counter-spell-toast');
    if (existing) existing.remove();
    var toast = document.createElement('div');
    toast.id = 'counter-spell-toast';
    toast.style.cssText = 'position:fixed;top:64px;left:50%;transform:translateX(-50%);' +
        'background:#ffc107;color:#000;padding:8px 24px;border-radius:20px;font-size:0.9rem;' +
        'font-weight:700;z-index:9995;pointer-events:none;box-shadow:0 2px 12px rgba(0,0,0,0.25);';
    toast.textContent = '🪄 ' + casterName + ' cast a Counter-Spell! 🐔';
    document.body.appendChild(toast);
    setTimeout(function() { if (toast.parentNode) toast.remove(); }, 4000);
}

async function castCounterSpell() {
    try { await connection.invoke('CastCounterSpell'); } catch(e) { console.error(e); }
}

async function hideVotes() {
    try { await connection.invoke('HideVotes'); } catch(e) { console.error(e); }
}

async function resetVotes() {
    // C6: always confirm — previously this was skipped once votes were revealed, so a stray
    // bare-R keypress after a reveal wiped the round for everyone with no warning.
    const anyVoteCast = roomState.participants.some(p => p.hasVoted);
    if (anyVoteCast) {
        if (!confirm('Are you sure? This will reset all votes for everyone.')) return;
    }
    try { await connection.invoke('ResetVotes'); } catch(e) { console.error(e); }
}

async function addStory() {
    const input = document.getElementById('newStoryInput');
    const title = input.value.trim();
    if (!title) return;
    try {
        await connection.invoke('AddStory', title);
        input.value = '';
    } catch(e) { console.error(e); }
}

async function setCurrentStory(storyId) {
    try { await connection.invoke('SetCurrentStory', storyId); } catch(e) { console.error(e); }
    if (_isMobile) _closeStoriesSheet();
}

async function deleteStory(storyId) {
    if (!confirm('Delete this story?')) return;
    try { await connection.invoke('DeleteStory', storyId); } catch(e) { console.error(e); }
}

async function toggleAutoReveal(enabled) {
    await _invokeRoomSetting('autoReveal', String(enabled),
        () => connection.invoke('ToggleAutoReveal', enabled));
}

// N3: room-level reveal ordering toggle
async function toggleRevealOrdering(enabled) {
    await _invokeRoomSetting('revealMajorityFirst', String(enabled),
        () => connection.invoke('ToggleRevealOrdering', enabled));
}

async function toggleObserver(enabled) {
    isObserver = enabled;
    selectedVote = null;
    renderCards();
    // Re-join as observer/participant
    try {
        await connection.invoke('LeaveRoom');
        const _pin2 = sessionStorage.getItem('es_roomPin_' + ROOM_CONFIG.roomName) || null;
        await connection.invoke('JoinRoom', ROOM_CONFIG.roomName, ROOM_CONFIG.playerName, enabled, _pin2, _participantKey());
    } catch(e) { console.error(e); }
}

async function changeEstimateSet(setName) {
    const customDiv = document.getElementById('customEstimatesDiv');
    if (setName === 'custom') {
        customDiv.style.display = 'block';
        return;
    }
    if (!confirm('Are you sure? Changing the estimate set will reset all votes for everyone.')) {
        // Revert the dropdown to the currently active estimate set
        document.getElementById('estimateSetSelect').value = roomState.estimateSet || 'fibonacci';
        return;
    }
    customDiv.style.display = 'none';
    try { await connection.invoke('SetEstimateSet', setName, null); } catch(e) { console.error(e); }
}

async function applyCustomEstimates() {
    const val = document.getElementById('customEstimatesInput').value.trim();
    if (!val) return;
    try { await connection.invoke('SetEstimateSet', 'custom', val); } catch(e) { console.error(e); }
}

async function sendChat() {
    const input = document.getElementById('chatInput');
    const msg = input.value.trim();
    if (!msg) return;
    _ifConnected(function () {
        connection.invoke('SendChat', msg).catch(function(e){ console.error(e); });
        input.value = '';
    });
}

async function startTimer(seconds) {
    try { await connection.invoke('StartTimer', seconds); } catch(e) { console.error(e); }
}

async function stopTimer() {
    try { await connection.invoke('StopTimer'); } catch(e) { console.error(e); }
    stopLocalTimer();
}

async function leaveRoom() {
    if (typeof stopSeasonalAmbience === 'function') stopSeasonalAmbience();
    try { await connection.invoke('LeaveRoom'); } catch(e) { }
    window.location.href = '/';
}

async function promptRename() {
    const newName = prompt('Enter new name:', ROOM_CONFIG.playerName);
    if (newName && newName.trim()) {
        ROOM_CONFIG.playerName = newName.trim();
        localStorage.setItem('es_playerName', ROOM_CONFIG.playerName);
        try { await connection.invoke('UpdateName', ROOM_CONFIG.playerName); } catch(e) { console.error(e); }
    }
}

// ============================================================
// Timer
// ============================================================
function startLocalTimer(seconds) {
    stopLocalTimer();
    timerSeconds = seconds;
    const display = document.getElementById('timerDisplay');
    const value = document.getElementById('timerValue');
    display.style.display = 'inline-flex';
    value.textContent = timerSeconds;

    timerInterval = setInterval(() => {
        timerSeconds--;
        value.textContent = timerSeconds;
        // Start timer audio when countdown hits the trigger point
        if (typeof getTimerAudioSettings === 'function' && typeof startTimerAudio === 'function') {
            const _ta = getTimerAudioSettings();
            if (timerSeconds === (_ta.triggerAt || 10)) startTimerAudio(timerSeconds);
        }
        if (timerSeconds <= 0) {
            stopLocalTimer();
            if (typeof stopTimerAudio === 'function') stopTimerAudio();
            value.textContent = '⏰';
        }
    }, 1000);
}

function stopLocalTimer() {
    if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
    document.getElementById('timerDisplay').style.display = 'none';
}

// toggleStoriesPanel — defined later near AK1 with full collapse logic

// ============================================================
// Chat Toggle
// ============================================================
function toggleChat() {
    const panel = document.getElementById('chatPanel');
    const isCurrentlyExpanded = panel.classList.contains('expanded');
    if (!isCurrentlyExpanded && roomState.participants.length <= 1) {
        var t = document.createElement('div');
        t.style.cssText = 'position:fixed;bottom:80px;left:50%;transform:translateX(-50%);background:rgba(0,0,0,0.75);color:#fff;padding:8px 16px;border-radius:20px;font-size:0.82rem;z-index:2000;pointer-events:none;';
        t.textContent = '💬 No one else is here yet — chat will appear when others join';
        document.body.appendChild(t);
        setTimeout(function() { if (t.parentNode) t.remove(); }, 3000);
        return;
    }
    const body = document.getElementById('chatBody');
    const icon = document.getElementById('chatToggleIcon');
    const isExpanded = panel.classList.toggle('expanded');
    body.style.display = isExpanded ? 'flex' : 'none';
    icon.textContent = isExpanded ? '▲' : '▼';

    const isMobile = window.innerWidth < 992;
    const basePad = isMobile ? '56px' : '48px';
    document.getElementById('roomLayout').style.paddingBottom = isExpanded ? '280px' : basePad;

}

// ============================================================
// Export CSV
// ============================================================
function exportCSV() {
    const csvField = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [['Story', 'Final Estimate', 'Completed']];
    roomState.stories.forEach(s => {
        rows.push([s.title, s.finalEstimate || '', s.isCompleted ? 'Yes' : 'No']);
    });
    const csv = rows.map(r => r.map(csvField).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${ROOM_CONFIG.roomName}-estimates.csv`;
    a.click();
    URL.revokeObjectURL(url);
}

// ============================================================
// Vote History
// ============================================================
function renderVoteHistory() {
    const section = document.getElementById('voteHistorySection');
    const list = document.getElementById('voteHistoryList');
    if (!section || !list) return;

    if (roomState.history.length === 0) { section.style.display = 'none'; return; }
    section.style.display = '';

    const awardsBtn = document.getElementById('awards-trigger-btn');
    if (awardsBtn) awardsBtn.style.display = roomState.history.length >= 2 ? '' : 'none';
    const analyticsBtn = document.getElementById('analytics-trigger-btn');
    if (analyticsBtn) analyticsBtn.style.display = roomState.history.length >= 2 ? '' : 'none';

    list.innerHTML = '';
    roomState.history.forEach(entry => {
        const div = document.createElement('div');
        div.className = 'vote-history-entry';
        const avg = entry.stats?.average ?? '-';
        const min = entry.stats?.min ?? '-';
        const max = entry.stats?.max ?? '-';
        const consensus = entry.stats?.isConsensus ? ' 🎉' : '';
        div.innerHTML = `
            <span class="vote-history-story" title="${escHtml(entry.story)}">${escHtml(entry.story)}</span>
            <span class="vote-history-stats">
                <span title="Average">avg: <strong>${avg}</strong></span>
                <span title="Min/Max">${min}–${max}</span>
                ${consensus ? `<span>${consensus}</span>` : ''}
            </span>`;
        list.appendChild(div);
    });
}

function toggleVoteHistory() {
    const list = document.getElementById('voteHistoryList');
    const chevron = document.getElementById('voteHistoryChevron');
    if (!list) return;
    const isHidden = list.style.display === 'none';
    list.style.display = isHidden ? '' : 'none';
    if (chevron) chevron.textContent = isHidden ? '▴' : '▾';
}

// ============================================================
// F11/P2 — Reference deck (calibration anchors)
//
// Estimate drift between sessions is caused by nobody remembering what last month's 5 felt
// like. The anchors are just story ids on the room, resolved against the story list here.
// ============================================================
function _renderReferenceDeck() {
    var wrap = document.getElementById('referenceDeck');
    var list = document.getElementById('referenceDeckList');
    if (!wrap || !list) return;

    var ids = roomState.referenceStoryIds || [];
    var anchors = ids.map(function (id) {
        return (roomState.stories || []).find(function (s) { return s.id === id; });
    }).filter(Boolean);

    // Nothing pinned and nothing pinnable: stay out of the way entirely.
    var pinnable = (roomState.stories || []).some(function (s) { return s.isCompleted && s.finalEstimate; });
    if (anchors.length === 0 && !(roomState.isHost && pinnable)) { wrap.style.display = 'none'; return; }
    wrap.style.display = '';

    if (anchors.length === 0) {
        list.innerHTML = '<div class="reference-deck-empty">No anchors pinned yet — pin a few estimated stories so the room has something to calibrate against.</div>';
        return;
    }

    list.innerHTML = '';
    anchors.forEach(function (s) {
        var card = document.createElement('button');
        card.type = 'button';
        card.className = 'reference-anchor';
        card.title = s.notes ? 'Click to read the notes' : s.title;
        card.innerHTML =
            '<span class="reference-anchor-value">' + escHtml(s.finalEstimate || '?') + '</span>' +
            '<span class="reference-anchor-title">' + escHtml(s.title || 'Untitled') + '</span>';
        card.onclick = function () { _showReferenceAnchor(s); };
        list.appendChild(card);
    });
}

function _showReferenceAnchor(story) {
    var body = '<div class="mb-2"><span class="badge bg-primary">' + escHtml(story.finalEstimate || '?') + '</span></div>' +
        '<div class="fw-semibold mb-2">' + escHtml(story.title || 'Untitled') + '</div>' +
        (story.notes ? '<div class="small" style="white-space:pre-wrap;">' + escHtml(story.notes) + '</div>'
                     : '<div class="small text-muted">No notes on this story.</div>');
    _f11Modal('Reference anchor', body);
}

function toggleReferenceDeck() {
    var list = document.getElementById('referenceDeckList');
    var chevron = document.getElementById('referenceDeckChevron');
    if (!list) return;
    var hidden = list.style.display === 'none';
    list.style.display = hidden ? '' : 'none';
    if (chevron) chevron.textContent = hidden ? '▴' : '▾';
}

function openReferenceDeckPicker() {
    var done = (roomState.stories || []).filter(function (s) { return s.isCompleted && s.finalEstimate; });
    if (done.length === 0) {
        _showToastAD('Nothing to pin yet — complete a story with a final estimate first', 'warning');
        return;
    }
    var picked = roomState.referenceStoryIds || [];
    var rows = done.map(function (s) {
        var checked = picked.indexOf(s.id) >= 0 ? ' checked' : '';
        return '<label class="d-flex align-items-center gap-2 py-1">' +
            '<input type="checkbox" class="form-check-input mt-0 ref-pick" value="' + escHtml(s.id) + '"' + checked + ' />' +
            '<span class="badge bg-secondary">' + escHtml(s.finalEstimate) + '</span>' +
            '<span class="flex-grow-1 text-truncate">' + escHtml(s.title || 'Untitled') + '</span></label>';
    }).join('');

    var modal = _f11Modal('Pin calibration anchors',
        '<p class="small text-muted">Pick up to 5. One per distinct value works best — the point is a ladder, not a list.</p>' +
        '<div style="max-height:50vh;overflow:auto;">' + rows + '</div>',
        [{ label: 'Save anchors', cls: 'btn-primary', onClick: function (m) {
            var chosen = Array.prototype.slice.call(m.querySelectorAll('.ref-pick:checked')).map(function (c) { return c.value; });
            if (chosen.length > 5) {
                _showToastAD('At most 5 anchors — the extras were dropped', 'warning');
                chosen = chosen.slice(0, 5);
            }
            ReferenceDeckNet.set(chosen);
            return true;
        }}]);
    return modal;
}

// Auto-suggest: a story that lands unanimously on a value nothing is pinned at is exactly the
// anchor the room is missing. Host-only and one nudge per value, so it never nags.
var _refSuggested = {};
function _maybeSuggestAnchor(story) {
    if (!roomState.isHost || !story || !story.finalEstimate) return;
    if ((roomState.referenceStoryIds || []).length >= 5) return;
    var value = String(story.finalEstimate);
    if (_refSuggested[value]) return;
    var already = (roomState.referenceStoryIds || []).some(function (id) {
        var s = (roomState.stories || []).find(function (x) { return x.id === id; });
        return s && String(s.finalEstimate) === value;
    });
    if (already) return;
    _refSuggested[value] = true;
    _f11Modal('Pin this as the reference ' + escHtml(value) + '?',
        '<p>“' + escHtml(story.title || 'Untitled') + '” came in at <strong>' + escHtml(value) + '</strong> and nothing is pinned at that value yet.</p>' +
        '<p class="small text-muted mb-0">Anchors show under the card deck so the next session has something concrete to compare against.</p>',
        [{ label: 'Pin it', cls: 'btn-primary', onClick: function () {
            ReferenceDeckNet.set((roomState.referenceStoryIds || []).concat([story.id]));
            return true;
        }}]);
}

// ============================================================
// F11/P3 — Absentee pre-votes
//
// Shown as greyed "absent" cards beside the live participants. Values stay hidden until the
// reveal exactly like live votes; whether they move the room's numbers is the host's call
// (countProxyVotes) and is enforced server-side, not here.
// ============================================================
function _renderProxyVotes() {
    var strip = document.getElementById('proxyVotesStrip');
    if (!strip) return;
    // Server shape: [{ name, vote, hasVoted }], with `vote` null until the reveal.
    var proxies = roomState.proxyVotes || [];
    if (!Array.isArray(proxies) || proxies.length === 0) { strip.style.display = 'none'; strip.innerHTML = ''; return; }
    strip.style.display = '';

    var counted = roomState.countProxyVotes
        ? 'counting toward the average'
        : 'shown but not counted';
    strip.innerHTML = '<div class="proxy-votes-label">📮 Pre-cast by people who aren’t here — ' + counted + '</div>';
    var row = document.createElement('div');
    row.className = 'proxy-votes-row';
    proxies.slice().sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); }).forEach(function (pv) {
        var value = pv.vote;
        var card = document.createElement('div');
        card.className = 'proxy-vote-card' + (roomState.countProxyVotes ? ' counted' : '');
        card.title = pv.name + (value == null ? ' — pre-cast, hidden until reveal' : ' — pre-cast ' + value);
        card.innerHTML = '<span class="proxy-vote-value">' + (value == null ? '🂠' : escHtml(value)) + '</span>' +
                         '<span class="proxy-vote-name">' + escHtml(pv.name) + '</span>';
        row.appendChild(card);
    });
    strip.appendChild(row);
}

function _syncCountProxyVotesToggle() {
    var chk = document.getElementById('countProxyVotesCheck');
    if (chk) chk.checked = roomState.countProxyVotes === true;
}

function toggleCountProxyVotes(enabled) {
    ProxyVoteNet.setCounted(enabled);
}

// ============================================================
// F11/P7 — Estimate prediction pool
//
// Call the number the room will land on before the reveal. Only the headcount is public
// before resolution — publishing who called what would anchor exactly the way showing live
// votes would.
// ============================================================
function _renderPredictionPanel() {
    var panel = document.getElementById('predictionPanel');
    if (!panel) return;
    if (!roomState.currentStoryId || roomState.votesRevealed) { panel.style.display = 'none'; return; }
    panel.style.display = '';

    var values = (currentEstimateValues || []).filter(function (v) { return v !== '☕'; });
    var mine = roomState.myPrediction;
    var head = '<div class="prediction-head">🔮 Call it — what will the room land on? ' +
        '<span class="prediction-count">' + roomState.predictionCount + ' call' +
        (roomState.predictionCount === 1 ? '' : 's') + ' in</span></div>';

    var cards = values.map(function (v) {
        return '<button type="button" class="prediction-card' + (mine === v ? ' selected' : '') + '" ' +
               'data-prediction="' + escHtml(v) + '">' + escHtml(v) + '</button>';
    }).join('');

    panel.innerHTML = head + '<div class="prediction-row">' + cards +
        (mine ? '<button type="button" class="prediction-clear" data-prediction="">clear</button>' : '') + '</div>';

    panel.querySelectorAll('[data-prediction]').forEach(function (btn) {
        btn.onclick = function () {
            var v = btn.getAttribute('data-prediction');
            PredictionNet.cast(v === '' ? null : v);
        };
    });
}

function _showPredictionResult(result) {
    if (!result || !result.entries || result.entries.length === 0) return;
    var correct = result.entries.filter(function (e) { return e.correct; });
    var line = correct.length === 0
        ? 'Nobody called ' + escHtml(result.finalEstimate || '?') + '.'
        : correct.map(function (e) { return escHtml(e.name); }).join(', ') +
          ' called ' + escHtml(result.finalEstimate || '?') + '.';
    appendChat('System', '🔮 ' + line.replace(/<[^>]*>/g, ''), null);
    if (correct.length > 0 && window.Pet && Pet.react) Pet.react('prediction');
}

// ============================================================
// Small shared modal used by the F11 in-room prompts. The games each build their own
// full-screen overlay; these are one-question dialogs and a Bootstrap modal is the right
// size of tool. Returns the element so a caller can read its inputs.
// ============================================================
function _f11Modal(title, bodyHtml, buttons) {
    var host = document.createElement('div');
    host.className = 'modal fade';
    host.tabIndex = -1;
    var btnHtml = (buttons || []).map(function (b, i) {
        return '<button type="button" class="btn ' + (b.cls || 'btn-secondary') + '" data-f11-btn="' + i + '">' +
               escHtml(b.label) + '</button>';
    }).join('');
    host.innerHTML =
        '<div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
        '<div class="modal-header"><h5 class="modal-title">' + escHtml(title) + '</h5>' +
        '<button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
        '<div class="modal-body">' + bodyHtml + '</div>' +
        '<div class="modal-footer"><button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">Close</button>' +
        btnHtml + '</div></div></div>';
    document.body.appendChild(host);
    var inst = new bootstrap.Modal(host);
    (buttons || []).forEach(function (b, i) {
        host.querySelector('[data-f11-btn="' + i + '"]').onclick = function () {
            if (b.onClick(host) !== false) inst.hide();
        };
    });
    host.addEventListener('hidden.bs.modal', function () { host.remove(); });
    inst.show();
    return host;
}

// ============================================================
// Story Import
// ============================================================
async function importStories() {
    const input = document.getElementById('importStoriesInput');
    if (!input) return;
    const lines = input.value.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    if (lines.length === 0) return;
    for (const line of lines) {
        try { await connection.invoke('AddStory', line); } catch(e) { console.error(e); }
    }
    input.value = '';
    const details = input.closest('details');
    if (details) details.removeAttribute('open');
}

async function importFromJira() {
    const s = typeof getJiraSettings === 'function' ? getJiraSettings() : {};
    const domain = (s.domain || '').trim();
    const email  = (s.email  || '').trim();
    const token  = (s.token  || '').trim();
    const jqlEl  = document.getElementById('jiraImportJql');
    const jql    = (jqlEl?.value || s.jql || '').trim();
    const creds  = document.getElementById('jiraImportCreds');
    const status = document.getElementById('jiraImportStatus');

    if (!domain || !email || !token) {
        if (creds) creds.style.display = '';
        return;
    }
    if (creds) creds.style.display = 'none';
    if (!jql) { if (status) status.textContent = '⚠️ Enter a JQL filter first'; return; }

    if (status) status.textContent = '⏳ Importing…';
    try {
        await connection.invoke('ImportFromJira', domain, email, token, jql);
        const details = document.getElementById('jiraImportDetails');
        if (details) details.removeAttribute('open');
    } catch(e) {
        if (status) status.textContent = `❌ ${e.message || 'Import failed'}`;
    }
}

document.getElementById('importGitHubIssues')?.addEventListener('click', async event => {
    if (!roomState.isHost || !connection) return;
    const button = event.currentTarget;
    const repository = document.getElementById('gitHubRepository').value.trim();
    const tokenField = document.getElementById('gitHubIssueToken');
    const status = document.getElementById('gitHubImportStatus');
    const token = tokenField.value.trim();
    tokenField.value = '';
    button.disabled = true;
    status.textContent = 'Importing…';
    try {
        const count = await connection.invoke('ImportFromGitHub', repository, token || null);
        status.textContent = count ? `Imported ${count} issues.` : 'No new open issues in the returned results.';
    } catch (error) { status.textContent = error.message || 'GitHub import failed.'; }
    finally { button.disabled = false; }
});

// ============================================================
// Skip Vote Toggle
// ============================================================
function toggleSkipVoteCard(enabled) {
    skipVoteEnabled = enabled;
    renderCards();
}

// ============================================================
// Keyboard Shortcuts
// ============================================================
document.addEventListener('keydown', (e) => {
    // Don't fire shortcuts when typing or when any modal is open
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
    if (document.querySelector('.modal.show')) return;

    if (e.code === 'Space' && !roomState.votesRevealed) { e.preventDefault(); revealVotes(); }
    if (e.key === 'Enter' && !roomState.votesRevealed) { e.preventDefault(); revealVotes(); }
    if (e.code === 'KeyR' && !e.ctrlKey) resetVotes();
    if (e.code === 'KeyF') togglePresentationMode();
    if (e.code === 'KeyN') {
        e.preventDefault();
        const inp = document.getElementById('newStoryInput');
        if (inp) { inp.focus(); inp.select(); }
    }
    if (e.key === '?') {
        if (typeof openSettingsModal === 'function') openSettingsModal('about');
    }
    if (_kbShortcutsEnabled && !e.ctrlKey && !e.altKey) {
        // 0: select ☕ card
        if (e.code === 'Digit0') { _selectCardByValue('☕'); }
        // 1–9: select nth card by position
        const numMatch = e.code.match(/^Digit([1-9])$/);
        if (numMatch) {
            const idx = parseInt(numMatch[1], 10) - 1;
            const values = skipVoteEnabled ? [...currentEstimateValues, '🚫'] : currentEstimateValues;
            if (idx < values.length) castVote(values[idx]);
        }
        // C → coffee, Q → question mark, - → skip vote
        if (e.code === 'KeyC') { e.preventDefault(); _selectCardByValue('☕'); }
        if (e.code === 'KeyQ') { e.preventDefault(); _selectCardByValue('?'); }
        if (e.code === 'Minus') { e.preventDefault(); _selectCardByValue('🚫'); }
    }
    // ← / , → previous card;  → / . → next card
    if ((e.key === 'ArrowLeft' || e.key === ',') && !e.ctrlKey && !e.altKey) { e.preventDefault(); _navigateCard(-1); }
    if ((e.key === 'ArrowRight' || e.key === '.') && !e.ctrlKey && !e.altKey) { e.preventDefault(); _navigateCard(1); }
});

function _navigateCard(dir) {
    const isObsMode = isObserver || roomState.participants.some(p => p.connectionId === connection?.connectionId && p.isGhost);
    if (isObsMode) return;
    const values = skipVoteEnabled ? [...currentEstimateValues, '🚫'] : currentEstimateValues;
    const idx = selectedVote != null ? values.indexOf(selectedVote) : -1;
    const next = Math.max(0, Math.min(values.length - 1, idx + dir));
    castVote(values[next]);
}

function _selectCardByValue(val) {
    const values = skipVoteEnabled ? [...currentEstimateValues, '🚫'] : currentEstimateValues;
    if (values.includes(val)) castVote(val);
}

document.getElementById('newStoryInput').addEventListener('keypress', e => { if (e.key === 'Enter') addStory(); });
document.getElementById('chatInput').addEventListener('keypress', e => { if (e.key === 'Enter') sendChat(); });
initVibePanel();
loadKbSettings();
loadReactionSettings();
loadTimerClockSettings();
// X2: apply change-vote hint body class from saved setting
if (localStorage.getItem('es_changeVoteHint') !== '0') document.body.classList.add('show-change-hint');
if (typeof startSeasonalAmbience === 'function') startSeasonalAmbience();

// ============================================================
// Sound Preference Prompt (N5) — shown once per page load on room join
// ============================================================
// P9.3 (Feature9): the host used to get the sound-preferences modal and the host
// settings-lock modal stacked simultaneously on first join. Sequence them instead — sound
// prefs first, host-lock chooser only once that's resolved (shown+dismissed, or skipped).
var _seqSoundDone = false;
var _seqHostReady = false;
var _seqHostShown = false;
function _seqMaybeShowHost() {
    if (_seqHostShown || !_seqHostReady || !_seqSoundDone) return;
    _seqHostShown = true;
    _showHostSetupPrompt();
}

function _promptSoundPreferenceOnce() {
    function _soundDone() { _seqSoundDone = true; _seqMaybeShowHost(); }
    if (sessionStorage.getItem('es_soundAsked')) { _soundDone(); return; }
    var muted = getAllSoundsOff();
    if (muted) { sessionStorage.setItem('es_soundAsked','1'); _soundDone(); return; }
    var anyOn = false;
    if (typeof getTimerAudioSettings === 'function') {
        var ta = getTimerAudioSettings();
        if (ta.theme && ta.theme !== 'silent') anyOn = true;
    }
    if (typeof getAmbientSettings === 'function') {
        var am = getAmbientSettings();
        if (am.source && am.source !== 'none') anyOn = true;
    }
    if (!anyOn) { _soundDone(); return; }
    sessionStorage.setItem('es_soundAsked', '1');
    // If user saved a default choice, apply it silently without showing the modal
    var defaultChoice = localStorage.getItem('es_soundDefaultChoice');
    if (defaultChoice && typeof _applySoundChoice === 'function') {
        _applySoundChoice(defaultChoice);
        _soundDone();
        return;
    }
    var modalEl = document.getElementById('soundConfirmModal');
    if (modalEl && typeof bootstrap !== 'undefined') {
        modalEl.addEventListener('hidden.bs.modal', _soundDone, { once: true });
        bootstrap.Modal.getOrCreateInstance(modalEl).show();
    } else {
        _soundDone();
    }
}

// ============================================================
// AC — Session Timer + Clock (AC1, AC2)
// ============================================================
var _acTimerStart = null;
var _acLastStoryId = null;

// AG3: Hook called by saveTimerClockSettings (site.js) to access room-internal timer vars
function _acOnTimerEnabled(showTimerEl) {
    if (showTimerEl && showTimerEl.checked && _acLastStoryId !== null && !_acTimerStart) {
        _acTimerStart = Date.now();
    }
}
window._acOnTimerEnabled = _acOnTimerEnabled;

// AC2: one persistent tick interval drives both timer and clock
function loadTimerClockSettings() {
    setInterval(_acTick, 1000);
    _acTick();
    _addPanelCloseButtons();
}

// AE7: Add × close buttons to dismissable panels
function _addPanelCloseButtons() {
    var panels = [
        {
            id: 'vibeCheckPanel',
            hide: function() {
                localStorage.setItem('es_hideVibeCheck', '1');
            }
        },
        {
            id: 'keyboard-legend',
            hide: function() {
                localStorage.setItem('es_kbShortcuts', 'false');
                var cb = document.getElementById('kb-shortcuts-toggle');
                if (cb) cb.checked = false;
                if (typeof toggleKbShortcuts === 'function') toggleKbShortcuts(false);
            }
        },
        // session-tc-bar × button is baked directly into Index.cshtml HTML (panel-close-btn static)
    ];
    panels.forEach(function(p) {
        var panel = document.getElementById(p.id);
        if (!panel) return;
        if (panel.querySelector('.panel-close-btn')) return;
        var btn = document.createElement('button');
        btn.className = 'panel-close-btn';
        btn.title = p.id === 'session-tc-bar'
            ? 'Hide until reload (use Settings to permanently disable)'
            : 'Hide this panel';
        btn.setAttribute('aria-label', 'Close panel');
        btn.innerHTML = '&times;';
        btn.onclick = function(e) {
            e.stopPropagation();
            panel.style.display = 'none';
            p.hide();
        };
        // Append at end; CSS handles positioning (float:right for block, order/margin for flex)
        panel.appendChild(btn);
    });
    // Respect saved vibe hide state
    if (localStorage.getItem('es_hideVibeCheck') === '1') {
        var vibe = document.getElementById('vibeCheckPanel');
        if (vibe) vibe.style.display = 'none';
    }
}

// The count-up timer always runs once the room state has loaded. With a story it times that
// story (restarts when the story changes); with no story ('' key) it times the round
// (restarts on a vote reset, see acRestartRoundTimer).
function acStartStoryTimer(storyId) {
    var key = storyId || '';
    if (_acTimerStart && key === _acLastStoryId) return;  // same story, already running
    _acLastStoryId = key;
    _acTimerStart = Date.now();
    _acTick();  // immediate refresh; persistent interval handles subsequent ticks
}

function acRestartRoundTimer() {
    if (_acLastStoryId === null) return;  // room state not loaded yet
    _acTimerStart = Date.now();
    _acTick();
}

// ── Manual timer mode (room setting "timerMode"): one shared start/pause/reset timer ──
// The server owns the state and sends elapsed milliseconds (not timestamps), so each client
// only needs its own clock for the time since the message arrived.
// (_acManual itself is declared near the top of this file: loadTimerClockSettings() runs
// _acTick() synchronously while the script loads, before this point is reached.)

function acApplyManualTimer(t) {
    t = t || {};
    _acManual = { running: t.running === true, baseMs: t.elapsedMs || 0, localStart: Date.now() };
    _acTick();
}

function _acManualElapsedMs() {
    return _acManual.baseMs + (_acManual.running ? Date.now() - _acManual.localStart : 0);
}

function acApplyTimerMode(mode, timer) {
    roomState.timerMode = mode === 'manual' ? 'manual' : 'auto';
    _acSyncTimerModeSelects();
    acApplyManualTimer(timer);
}

async function setTimerMode(mode) {
    await _invokeRoomSetting('timerMode', mode,
        () => connection.invoke('SetTimerMode', mode));
    // Denied / waiting for host approval: snap the dropdown back to the real value.
    _acSyncTimerModeSelects();
}

// The sidebar dropdown is the one real control; the Settings page copy follows it (see _roomMirrorSync).
function _acSyncTimerModeSelects() {
    var sel = document.getElementById('timerModeSelect');
    if (sel) sel.value = roomState.timerMode || 'auto';
    _roomMirrorSync();
}

// ── Settings page ⇄ room sidebar mirror ─────────────────────────────────────
// Every room-sidebar setting (⚙️ Settings, Estimate Set, Ghost, count-up timer mode) also shows
// up in Settings → Other. The sidebar controls stay the single source of truth: each copy is a
// dumb proxy that forwards edits to its original (so the original's handler, settings-lock
// check and server call run exactly once), and _roomMirrorSync copies the original's state back
// (value, checked, disabled, hidden, display, class) after any change, and while the modal is open.
var _roomMirror = { built: false, pairs: [] };
var _ROOM_MIRROR_JOBS = [
    { src: '#roomControlsPanel #room-settings-section > :not(h6):not(#roomPushControls):not([data-room-setting="timerMode"])', mount: 'room-settings-mount' },
    { src: '#roomControlsPanel [data-room-setting="estimateSet"]', mount: 'room-settings-mount' },
    { src: '#roomControlsPanel #ghostToggleBtn', mount: 'room-settings-mount' },
    { src: '#roomControlsPanel [data-room-setting="timerMode"]', mount: 'tc-timer-mode-mount' }
];

function _roomMirrorBuild() {
    if (_roomMirror.built) return;
    var anyMount = false;
    _ROOM_MIRROR_JOBS.forEach(function(job) {
        var mount = document.getElementById(job.mount);
        if (!mount) return;
        // Collect first: the copies are inserted into the document and must not be matched again.
        Array.prototype.slice.call(document.querySelectorAll(job.src)).forEach(function(srcRoot) {
            var dstRoot = srcRoot.cloneNode(true);
            var srcEls = [srcRoot].concat(Array.prototype.slice.call(srcRoot.querySelectorAll('*')));
            var dstEls = [dstRoot].concat(Array.prototype.slice.call(dstRoot.querySelectorAll('*')));
            dstEls.forEach(function(el, i) {
                ['change', 'click', 'input', 'keypress'].forEach(function(a) { el.removeAttribute('data-action-' + a); });
                if (el.id) el.id = el.id + '-m';
                if (el.tagName === 'LABEL' && el.htmlFor) el.htmlFor = el.htmlFor + '-m';
                _roomMirrorWire(srcEls[i], el);
                _roomMirror.pairs.push({ src: srcEls[i], dst: el });
            });
            mount.appendChild(dstRoot);
            anyMount = true;
        });
    });
    _roomMirror.built = true;
    var block = document.getElementById('room-settings-block');
    if (block && anyMount) block.hidden = false;
    // Server events change originals with plain `.checked = …` (no event), so poll while the modal is open.
    setInterval(function() {
        var m = document.getElementById('settingsModal');
        if (m && m.classList.contains('show')) _roomMirrorSync();
    }, 500);
}

function _roomMirrorWire(src, dst) {
    var tag = dst.tagName, type = (dst.type || '').toLowerCase();
    var later = function() { setTimeout(_roomMirrorSync, 250); };  // let the server round trip land
    if (tag === 'BUTTON') {
        dst.addEventListener('click', function() { src.click(); later(); });
    } else if (tag === 'SELECT' || (tag === 'INPUT' && (type === 'checkbox' || type === 'radio'))) {
        dst.addEventListener('change', function() {
            if (type === 'checkbox' || type === 'radio') src.checked = dst.checked; else src.value = dst.value;
            src.dispatchEvent(new Event('change', { bubbles: true }));
            later();
        });
    } else if (tag === 'INPUT' || tag === 'TEXTAREA') {
        dst.addEventListener('input', function() { src.value = dst.value; });  // applied by the copied button
    }
}

function _roomMirrorSync() {
    if (!_roomMirror.built) return;
    _roomMirror.pairs.forEach(function(p) {
        var s = p.src, d = p.dst, tag = s.tagName, type = (s.type || '').toLowerCase();
        if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) {
            if (d.checked !== s.checked) d.checked = s.checked;
        } else if ((tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') && document.activeElement !== d) {
            if (d.value !== s.value) d.value = s.value;
        } else if (tag === 'BUTTON' && d.innerHTML !== s.innerHTML) {
            d.innerHTML = s.innerHTML;
        }
        if (d.disabled !== s.disabled && 'disabled' in s) d.disabled = s.disabled;
        if (d.hidden !== s.hidden) d.hidden = s.hidden;
        if (d.style.display !== s.style.display) d.style.display = s.style.display;
        if (d.className !== s.className) d.className = s.className;
    });
}

async function manualTimerAction(action) {
    try { await connection.invoke('ManualTimerAction', action); } catch (e) { console.error(e); }
}

function manualTimerToggle() {
    manualTimerAction(_acManual.running ? 'pause' : 'start');
}

// AG1+AG2: saveTimerClockSettings and _tcToggleMode moved to site.js so they are
// available on all pages (not just the Room page). _acOnTimerEnabled below exposes
// the room-internal timer-start logic as a hook for site.js to call.

function _acTick() {
    var bar = document.getElementById('session-tc-bar');
    if (!bar) return;

    // Respect widget hide — if the user dismissed this panel via the widget system,
    // keep it hidden regardless of timer/clock state. Without this, the 1-second tick
    // overrides the display:none set by _widgetClose, making the hide non-functional.
    var _wgtLayout = typeof _wgtGetLayout === 'function' ? _wgtGetLayout() : {};
    if ((_wgtLayout['session-tc-bar'] || {}).hidden) { bar.style.display = 'none'; return; }

    var showTimer = localStorage.getItem('es_showTimer') !== '0';
    var showClock = localStorage.getItem('es_showClock') !== '0';
    var hasStory  = _acLastStoryId !== null;  // true once room state has loaded (story or not)

    // AH9: per-segment session-hide (separate × for timer and clock)
    var sessionHideTimer = sessionStorage.getItem('es_hideTimer') === '1';
    var sessionHideClock = sessionStorage.getItem('es_hideClock') === '1';

    var manualMode   = roomState.timerMode === 'manual';
    var timerActive  = showTimer && hasStory && !!_acTimerStart && !sessionHideTimer;
    var clockActive  = showClock && !sessionHideClock;
    // AE11b: timer enabled but no story yet → keep the bar up to show the "ready" hint,
    // even when the clock is off (otherwise the hint would never appear).
    var timerWaiting = showTimer && !sessionHideTimer && !hasStory;

    // Hide whole bar if nothing will show
    if (!timerActive && !clockActive && !timerWaiting) { bar.style.display = 'none'; return; }
    // AH2: use explicit 'flex' — inline style overrides, no d-flex class needed
    bar.style.display = 'flex';

    // Timer segment (AI3: controlled via stc-timer-wrap container)
    var timerEl = document.getElementById('stc-timer');
    var timerWrap = document.getElementById('stc-timer-wrap');
    if (timerEl) {
        if (timerActive) {
            var elapsed = Math.floor((manualMode ? _acManualElapsedMs() : Date.now() - _acTimerStart) / 1000);
            var m = Math.floor(elapsed / 60), s = elapsed % 60;
            timerEl.textContent = '⏱ ' + String(m).padStart(2,'0') + ':' + String(s).padStart(2,'0');
            timerEl.style.opacity = '';
            timerEl.title = manualMode
                ? 'Shared timer — anyone in the room can start, pause or reset it'
                : (_acLastStoryId ? 'Time on current story' : 'Time on this round');
            if (typeof _applyTimerStyle === 'function') _applyTimerStyle(timerEl);  // AK6
            if (timerWrap) timerWrap.style.display = '';
        } else if (showTimer && !sessionHideTimer && !hasStory) {
            // AE11b: timer enabled but no story active — show a waiting hint
            timerEl.textContent = '⏱ —:——';
            timerEl.title = 'Timer ready — starts when the room loads';
            timerEl.style.opacity = '0.45';
            if (timerWrap) timerWrap.style.display = '';
        } else {
            timerEl.style.opacity = '';
            timerEl.title = '';
            if (timerWrap) timerWrap.style.display = 'none';
        }
    }

    // Manual-mode controls: visible only while the timer segment is, and only in manual mode
    var ctlWrap = document.getElementById('stc-timer-controls');
    if (ctlWrap) {
        ctlWrap.hidden = !(manualMode && timerActive);
        var tgl = document.getElementById('stc-timer-toggle');
        if (tgl) tgl.innerHTML = _acManual.running ? '&#10074;&#10074;' : '&#9654;';
    }

    // Separator — only show when a timer segment (active or waiting hint) AND the clock show
    var sep = document.getElementById('stc-sep');
    if (sep) sep.style.display = ((timerActive || timerWaiting) && clockActive) ? '' : 'none';

    // Clock segment (AI3: controlled via stc-clock-wrap container)
    var clockEl = document.getElementById('stc-clock');
    var clockWrap = document.getElementById('stc-clock-wrap');
    if (clockEl) {
        if (clockActive) {
            _acRenderClock(clockEl);
            if (clockWrap) clockWrap.style.display = '';
        } else {
            if (clockWrap) clockWrap.style.display = 'none';
        }
    }
}

function _acRenderClock(clockEl) {
    var tz = localStorage.getItem('es_clockTimezone') || '';
    var styleData = {};
    try { styleData = JSON.parse(localStorage.getItem('es_clockStyle') || '{}'); } catch(e) {}
    var mode = styleData.mode || 'digital';
    var now = new Date();

    if (mode === 'analog') {
        var sz = styleData.analogSize || 52;
        var existing = clockEl.querySelector('svg');
        if (!existing) {
            clockEl.innerHTML = _acAnalogSvgTemplate(sz);
        } else {
            // Update size if it changed
            existing.setAttribute('width', sz);
            existing.setAttribute('height', sz);
        }
        _acUpdateAnalogHands(clockEl, now, tz, styleData);
        if (window._acStyleAnalog) _acStyleAnalog(clockEl, styleData);   // AI: bg, hands, numbers
        clockEl.style.display = '';
        return;
    }

    // Digital
    clockEl.innerHTML = '';
    var options = { hour: '2-digit', minute: '2-digit', hour12: (styleData.h24 === false) };  // AI4: 12h/24h
    var tzName = '';
    if (tz) {
        options.timeZone = tz;
        try {
            var parts = new Intl.DateTimeFormat('en', { timeZone: tz, timeZoneName: 'short' }).formatToParts(now);
            var tzPart = parts.find(function(p) { return p.type === 'timeZoneName'; });
            if (tzPart) tzName = ' ' + tzPart.value;
        } catch(e) {}
    }
    var timeStr = now.toLocaleTimeString([], options);
    clockEl.textContent = '🕐 ' + timeStr + tzName;
    var color = styleData.color || '';
    var size = styleData.fontSize ? styleData.fontSize + 'px' : '';
    clockEl.style.color = color;
    clockEl.style.fontSize = size;
    clockEl.style.fontFamily = styleData.fontFamily || '';   // AI4
    clockEl.style.background = (styleData.bgColor && styleData.bgColor !== 'transparent') ? styleData.bgColor : '';  // AI1
    clockEl.style.display = '';
}

function _acAnalogSvgTemplate(sz) {
    // AF7: Use class instead of id to allow multiple analog clocks without duplicate HTML IDs
    var s = sz || 52;
    return '<svg class="ac-analog" width="' + s + '" height="' + s + '" viewBox="0 0 100 100">'
        + '<circle class="ac-face" cx="50" cy="50" r="46" fill="none" stroke="currentColor" stroke-width="2"/>'
        + '<line class="ac-hour" x1="50" y1="50" x2="50" y2="28" stroke="#212529" stroke-width="5" stroke-linecap="round"/>'
        + '<line class="ac-min"  x1="50" y1="50" x2="50" y2="16" stroke="#495057" stroke-width="3" stroke-linecap="round"/>'
        + '<line class="ac-sec"  x1="50" y1="55" x2="50" y2="12" stroke="#dc3545" stroke-width="1.5" stroke-linecap="round"/>'
        + '<circle cx="50" cy="50" r="2.5" fill="currentColor"/>'
        + '</svg>';
}

function _acUpdateAnalogHands(container, now, tz, styleData) {
    var displayDate = now;
    if (tz) {
        try {
            var s = now.toLocaleString('en-US', { timeZone: tz });
            displayDate = new Date(s);
        } catch(e) {}
    }
    var sec = displayDate.getSeconds();
    var min = displayDate.getMinutes();
    var hr  = displayDate.getHours() % 12;
    var sDeg = sec * 6;
    var mDeg = min * 6 + sec * 0.1;
    var hDeg = hr * 30 + min * 0.5;
    var svg = container.querySelector('svg');
    if (!svg) return;
    // AF7: Use class selectors (not #id) to support multiple analog clocks on the same page
    var setRot = function(cls, deg) {
        var el = svg.querySelector('.' + cls);
        if (el) el.setAttribute('transform', 'rotate(' + deg + ',50,50)');
    };
    setRot('ac-hour', hDeg);
    setRot('ac-min',  mDeg);
    setRot('ac-sec',  sDeg);
    var face = svg.querySelector('.ac-face');
    var face_style = styleData.face || 'minimal';
    var NS = 'http://www.w3.org/2000/svg';
    if (face) {
        if (face_style === 'filled') {
            face.setAttribute('fill', '#fff');
            face.setAttribute('stroke', 'currentColor');
            face.setAttribute('stroke-width', '3');
        } else if (face_style === 'classic') {
            face.setAttribute('fill', 'none');
            face.setAttribute('stroke', 'currentColor');
            face.setAttribute('stroke-width', '2');
        } else { // minimal
            face.setAttribute('fill', 'none');
            face.setAttribute('stroke', 'none');
        }
    }
    // Add/refresh cardinal tick marks for classic and filled (removed for minimal)
    svg.querySelectorAll('.ac-tick').forEach(function(t) { t.parentNode.removeChild(t); });
    if (face_style !== 'minimal') {
        [[50,6],[94,50],[50,94],[6,50]].forEach(function(pt) {
            var tick = document.createElementNS(NS, 'circle');
            tick.setAttribute('class', 'ac-tick');
            tick.setAttribute('cx', pt[0]);
            tick.setAttribute('cy', pt[1]);
            tick.setAttribute('r', face_style === 'filled' ? '4' : '3');
            tick.setAttribute('fill', 'currentColor');
            svg.insertBefore(tick, svg.firstChild);
        });
    }
    var hour = svg.querySelector('.ac-hour'); if (hour && styleData.hourColor) hour.setAttribute('stroke', styleData.hourColor);
    var minH = svg.querySelector('.ac-min');  if (minH && styleData.minColor)  minH.setAttribute('stroke', styleData.minColor);
    var secH = svg.querySelector('.ac-sec');  if (secH && styleData.secColor)  secH.setAttribute('stroke', styleData.secColor);
}

// ============================================================
// Helpers
// ============================================================

// ============================================================
// Vibe Check
// ============================================================
function initVibePanel() {
    const container = document.getElementById('vibeButtons');
    if (!container) return;
    VIBE_EMOJIS.forEach(emoji => {
        const btn = document.createElement('button');
        btn.className = 'vibe-btn';
        btn.dataset.vibe = emoji;
        btn.title = emoji;
        btn.textContent = emoji;
        btn.onclick = () => castVibeLocal(emoji);
        container.appendChild(btn);
    });
    // Clear button — hidden until a vibe is cast
    const clearBtn = document.createElement('button');
    clearBtn.id = 'vibeClearBtn';
    clearBtn.className = 'btn btn-xs btn-outline-secondary ms-1 py-0 px-1 d-none';
    clearBtn.title = 'Clear vibe';
    clearBtn.textContent = '✕';
    clearBtn.onclick = () => { if (_myVibe) castVibeLocal(_myVibe); }; // toggle off
    container.appendChild(clearBtn);
}

function castVibeLocal(emoji) {
    const isDeselect = _myVibe === emoji;
    if (isDeselect) {
        _myVibe = null;
        document.querySelectorAll('.vibe-btn').forEach(b => b.classList.remove('vibe-selected'));
        connection.invoke('CastVibe', '').catch(e => console.error(e));
        const clr = document.getElementById('vibeClearBtn');
        if (clr) clr.classList.add('d-none');
        return;
    }
    _myVibe = emoji;
    document.querySelectorAll('.vibe-btn').forEach(b =>
        b.classList.toggle('vibe-selected', b.dataset.vibe === emoji));
    connection.invoke('CastVibe', emoji).catch(e => console.error(e));
    // Show clear button
    const clr = document.getElementById('vibeClearBtn');
    if (clr) clr.classList.remove('d-none');

    const btn = document.querySelector('.vibe-btn[data-vibe="' + emoji + '"]');
    if (btn) {
        const floater = document.createElement('div');
        floater.className = 'vibe-float-emoji';
        floater.textContent = emoji;
        const r = btn.getBoundingClientRect();
        floater.style.left = (r.left + r.width / 2 - 14) + 'px';
        floater.style.top  = (r.top - 10) + 'px';
        document.body.appendChild(floater);
        setTimeout(() => floater.remove(), 950);
    }
}

function renderVibeDisplay(counts) {
    // Update count badges on each button
    document.querySelectorAll('.vibe-btn').forEach(btn => {
        const c = counts[btn.dataset.vibe] || 0;
        let badge = btn.querySelector('.vibe-count');
        if (!badge) { badge = document.createElement('span'); badge.className = 'vibe-count'; btn.appendChild(badge); }
        badge.textContent = c > 0 ? c : '';
    });
    // Summary line
    const summary = document.getElementById('vibeSummary');
    if (!summary) return;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    if (total === 0) { summary.textContent = ''; return; }
    summary.textContent = total + ' teammate' + (total !== 1 ? 's' : '') + ' checked in';
}

// ============================================================
// P1 — Keyboard Shortcuts
// ============================================================
function loadKbSettings() {
    var v = localStorage.getItem('es_kbShortcuts');
    _kbShortcutsEnabled = (v === null) ? true : (v === 'true');
    var el = document.getElementById('kb-shortcuts-toggle');
    if (el) el.checked = _kbShortcutsEnabled;
    _updateKeyboardLegend();
}

function toggleKbShortcuts(enabled) {
    _kbShortcutsEnabled = enabled;
    localStorage.setItem('es_kbShortcuts', String(enabled));
    _updateKeyboardLegend();
}
window.toggleKbShortcuts = toggleKbShortcuts;

function _updateKeyboardLegend() {
    var legend = document.getElementById('keyboard-legend');
    if (!legend) return;
    if (!_kbShortcutsEnabled) { legend.style.display = 'none'; return; }
    var values = skipVoteEnabled ? [...currentEstimateValues, '🚫'] : currentEstimateValues;
    var parts = [];
    // AK: each entry = 3D keycap + plain value label beside it
    values.forEach(function(v, i) {
        if (i < 9) parts.push('<span class="kb-entry"><span class="kb-key">' + (i + 1) + '</span><span class="kb-val">' + escHtml(v) + '</span></span>');
    });
    if (values.includes('☕')) parts.push('<span class="kb-entry"><span class="kb-key">C</span><span class="kb-val">☕</span></span>');
    if (values.includes('?'))  parts.push('<span class="kb-entry"><span class="kb-key">Q</span><span class="kb-val">?</span></span>');
    if (values.includes('🚫')) parts.push('<span class="kb-entry"><span class="kb-key">−</span><span class="kb-val">🚫</span></span>');
    parts.push('<span class="kb-entry"><span class="kb-key">,</span><span class="kb-key">←</span><span class="kb-val">◄</span></span>');
    parts.push('<span class="kb-entry"><span class="kb-key">.</span><span class="kb-key">→</span><span class="kb-val">►</span></span>');
    legend.innerHTML = parts.join(' ');
    legend.style.display = '';
}

function _populateRoomOtherSettings() {
    // Room-sidebar settings mirrored into this tab (built on first open, re-synced every open)
    try { _roomMirrorBuild(); _roomMirrorSync(); }
    catch (e) { console.error('Room settings mirror failed:', e); }  // never stop the rest of the tab populating
    // AE10: render the panel manager state
    if (typeof _wgtRenderSettingsPanel === 'function') _wgtRenderSettingsPanel();
    var icEl = document.getElementById('wgt-infinite-canvas-toggle');
    if (icEl) icEl.checked = _wgtInfiniteCanvas();
    var lockEl = document.getElementById('wgt-lock-toggle');
    if (lockEl) lockEl.checked = _wgtLocked();
    var kbEl = document.getElementById('kb-shortcuts-toggle');
    if (kbEl) kbEl.checked = _kbShortcutsEnabled;
    var rEnEl = document.getElementById('reaction-enabled-toggle');
    if (rEnEl) rEnEl.checked = _reactionEnabled;
    var rPalEl = document.getElementById('reaction-palette-input');
    if (rPalEl) rPalEl.value = _reactionPalette.join(' ');
    // AG4: update reaction preview whenever the modal opens
    if (typeof _renderReactionPreview === 'function') _renderReactionPreview();

    // AC4: populate timer/clock form
    var showTimerEl = document.getElementById('tc-show-timer');
    if (showTimerEl) showTimerEl.checked = localStorage.getItem('es_showTimer') !== '0';
    var showClockEl = document.getElementById('tc-show-clock');
    if (showClockEl) showClockEl.checked = localStorage.getItem('es_showClock') !== '0';
    var tzEl = document.getElementById('tc-timezone');
    if (tzEl) tzEl.value = localStorage.getItem('es_clockTimezone') || '';

    var styleData = {};
    try { styleData = JSON.parse(localStorage.getItem('es_clockStyle') || '{}'); } catch(e) {}
    var mode = styleData.mode || 'digital';
    var modeRadio = document.querySelector('input[name="tc-mode"][value="' + mode + '"]');
    if (modeRadio) modeRadio.checked = true;
    _tcToggleMode(mode);

    var colorEl = document.getElementById('tc-color');
    if (colorEl) colorEl.value = styleData.color || '#6c757d';
    var fsEl = document.getElementById('tc-font-size');
    if (fsEl) fsEl.value = styleData.fontSize || 13;
    var faceEl = document.getElementById('tc-face');
    if (faceEl) faceEl.value = styleData.face || 'minimal';
    var hourEl = document.getElementById('tc-hour-color');
    if (hourEl) hourEl.value = styleData.hourColor || '#212529';
    var minEl = document.getElementById('tc-min-color');
    if (minEl) minEl.value = styleData.minColor || '#495057';
    var secEl = document.getElementById('tc-sec-color');
    if (secEl) secEl.value = styleData.secColor || '#dc3545';
    var analogSizeEl = document.getElementById('tc-analog-size');
    if (analogSizeEl) analogSizeEl.value = styleData.analogSize || 52;

    // AI — custom clock face controls
    var bgTrans = (styleData.bgColor || 'transparent') === 'transparent';
    var bgTransEl = document.getElementById('tc-bg-transparent');
    if (bgTransEl) bgTransEl.checked = bgTrans;
    var bgEl = document.getElementById('tc-bg-color');
    if (bgEl) bgEl.value = bgTrans ? '#ffffff' : styleData.bgColor;
    var ffEl = document.getElementById('tc-font-family');
    if (ffEl) ffEl.value = styleData.fontFamily || 'monospace';
    var h24El = document.getElementById('tc-24h');
    if (h24El) h24El.checked = styleData.h24 !== false;
    var nsEl = document.getElementById('tc-number-style');
    if (nsEl) nsEl.value = styleData.numberStyle || 'none';
    var hands = styleData.hands || {};
    ['hour', 'min', 'sec'].forEach(function (k) {
        var h = hands[k] || {};
        var st = document.getElementById('tc-hand-' + k + '-style');
        var wd = document.getElementById('tc-hand-' + k + '-width');
        var ln = document.getElementById('tc-hand-' + k + '-length');
        var defW = { hour: 5, min: 3, sec: 1.5 }[k], defL = { hour: 50, min: 77, sec: 86 }[k];
        if (st) st.value = h.style || 'solid';
        if (wd) wd.value = h.width || defW;
        if (ln) ln.value = h.length || defL;
    });

    var prev = document.getElementById('tc-clock-preview');
    if (prev) _acRenderClock(prev);

    // AK6: populate count-up timer style controls + preview
    var tStyle = (typeof _getTimerStyle === 'function') ? _getTimerStyle() : {};
    var tColEl = document.getElementById('tc-timer-color');
    if (tColEl) tColEl.value = tStyle.color || '#6c757d';
    var tSizeEl = document.getElementById('tc-timer-size');
    if (tSizeEl) tSizeEl.value = tStyle.fontSize || 13;
    var tFontEl = document.getElementById('tc-timer-font');
    if (tFontEl) tFontEl.value = tStyle.fontFamily || '';
    if (typeof _applyTimerStyle === 'function') _applyTimerStyle(document.getElementById('tc-timer-preview'), tStyle);
}
window._populateRoomOtherSettings = _populateRoomOtherSettings;

// ============================================================
// P2 — Emoji Reactions
// ============================================================
function loadReactionSettings() {
    var v = localStorage.getItem('es_reactionEnabled');
    _reactionEnabled = (v === null) ? true : (v === 'true');
    try {
        var p = JSON.parse(localStorage.getItem('es_reactionPalette') || 'null');
        if (Array.isArray(p) && p.length > 0) _reactionPalette = p.slice(0, 8);
    } catch(e) {}
    initReactionPanel();
}

function saveReactionSettings() {
    var rEnEl = document.getElementById('reaction-enabled-toggle');
    if (rEnEl) {
        _reactionEnabled = rEnEl.checked;
        localStorage.setItem('es_reactionEnabled', String(_reactionEnabled));
        // AH10: clear session-hide when user explicitly re-enables reactions
        if (_reactionEnabled) sessionStorage.removeItem('es_hideReactions');
    }
    var rPalEl = document.getElementById('reaction-palette-input');
    if (rPalEl) {
        var parts = rPalEl.value.split(/\s+/).filter(Boolean).slice(0, 8);
        _reactionPalette = parts.length > 0 ? parts : [...REACTION_DEFAULT_PALETTE];
        localStorage.setItem('es_reactionPalette', JSON.stringify(_reactionPalette));
    }
    initReactionPanel();
}
window.saveReactionSettings = saveReactionSettings;

function initReactionPanel() {
    var panel = document.getElementById('reactionPanel');
    if (!panel) return;
    panel.innerHTML = '';
    // AH10: respect session-hide flag
    if (!_reactionEnabled || sessionStorage.getItem('es_hideReactions') === '1') {
        panel.style.display = 'none';
        return;
    }
    panel.style.display = '';
    // AH10: close button (session-only hide)
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'panel-close-btn';
    closeBtn.title = 'Hide until reload';
    closeBtn.innerHTML = '&times;';
    closeBtn.onclick = function(e) {
        e.stopPropagation();
        sessionStorage.setItem('es_hideReactions', '1');
        panel.style.display = 'none';
    };
    panel.style.position = 'relative';
    panel.appendChild(closeBtn);
    _reactionPalette.forEach(function(emoji) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'reaction-btn';
        btn.title = 'React: ' + emoji;
        btn.textContent = emoji;
        btn.onclick = function() { castReaction(emoji); };
        panel.appendChild(btn);
    });
}

// Room-Scene interactive props call these (defined here so they reach the SignalR connection).
window._rsRoomConfetti = function () {
    if (typeof triggerCelebration === 'function') triggerCelebration();
    if (typeof castReaction === 'function') castReaction('🎉');
};
window._rsRoomSound = function (id) {
    if (typeof _playSoundLocal === 'function') _playSoundLocal(id);
    if (connection) connection.invoke('TriggerSound', id).catch(function () {});
};

async function castReaction(emoji) {
    var now = Date.now();
    if (now - _reactionLastMs < REACTION_RATE_LIMIT_MS) return;
    _reactionLastMs = now;
    try { await connection.invoke('SendReaction', emoji); } catch(e) { console.error(e); }
}

function _reactionFloatFromBadge(senderCid, emoji) {
    var badge = document.querySelector('[data-connection-id="' + senderCid + '"]');
    var x, y;
    if (badge) {
        var r = badge.getBoundingClientRect();
        x = r.left + r.width / 2 - 16;
        y = r.top - 10;
    } else {
        x = window.innerWidth / 2 - 16;
        y = window.innerHeight * 0.6;
    }
    var floater = document.createElement('div');
    floater.className = 'reaction-float';
    floater.textContent = emoji;
    floater.style.left = x + 'px';
    floater.style.top  = y + 'px';
    document.body.appendChild(floater);
    setTimeout(function() { floater.remove(); }, 1400);
}

// ============================================================
// Q1 — Vote Cast Tick
// ============================================================
function _qPlayVoteTick() {
    if (getAllSoundsOff && getAllSoundsOff()) return;
    if (localStorage.getItem('es_voteTick') !== '1') return;
    try {
        var ctx = new (window.AudioContext || window.webkitAudioContext)();
        var osc  = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.connect(gain); gain.connect(ctx.destination);
        osc.type = 'sine';
        osc.frequency.value = 440;
        gain.gain.setValueAtTime(0.15, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08);
        osc.start(ctx.currentTime);
        osc.stop(ctx.currentTime + 0.09);
        osc.onended = function() { ctx.close(); };
    } catch(e) {}
}

// ============================================================
// Q2 — Desktop Notification on Reveal
// ============================================================
async function _qRequestNotifyPermission(enabled) {
    if (!enabled) return;
    if (!('Notification' in window)) { alert('Your browser does not support desktop notifications.'); return; }
    if (Notification.permission !== 'granted') {
        var result = await Notification.requestPermission();
        if (result !== 'granted') {
            var el = document.getElementById('desktop-notify-enabled');
            if (el) { el.checked = false; localStorage.setItem('es_desktopNotify', '0'); }
        }
    }
}
window._qRequestNotifyPermission = _qRequestNotifyPermission;

function _qTryDesktopNotify(stats) {
    if (localStorage.getItem('es_desktopNotify') !== '1') return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (!document.hidden) return;   // only fire when user is in another tab
    var msg = (stats && stats.isConsensus) ? '🎉 Consensus!' : 'Votes revealed';
    if (stats && stats.average != null) msg += ' · Avg: ' + stats.average;
    new Notification('EstimationStation', { body: msg, icon: '/favicon.ico', tag: 'es-reveal' });
}

// ============================================================
// Sequential Reveal (Poker Hand)
// ============================================================
function _sequentialReveal(votes, stats) {
    const cs = typeof getCelebrationSettings === 'function' ? getCelebrationSettings() : {};
    const useSuspense  = cs.suspenseReveal !== false && !isMobileLiteMode();
    // N3: room-level setting takes precedence over per-client preference
    const useOrdering  = roomState.revealMajorityFirst !== false;

    // Build base order (vote-cast order, then any remaining)
    const base = _roundVoteOrder.slice();
    roomState.participants.forEach(p => {
        if (votes[p.connectionId] && !base.includes(p.connectionId)) base.push(p.connectionId);
    });
    const voters = base.filter(cid => votes[cid] != null);

    // Consensus ordering: majority first, outlier last (extra pause)
    let revealOrder = voters;
    const outlierId = (useOrdering && stats && !stats.isConsensus) ? stats.shameParticipantId : null;
    if (outlierId && voters.includes(outlierId)) {
        revealOrder = [...voters.filter(cid => cid !== outlierId), outlierId];
    }

    // Render with votes hidden
    roomState.votesRevealed = false;
    renderParticipants();
    roomState.votesRevealed = true;

    // Timing config
    const speeds   = { fast: 500, normal: 800, dramatic: 1300 };
    const slotMs   = useSuspense ? (speeds[cs.suspenseSpeed || 'normal'] || 800) : 0;
    const flipGap  = cs.revealFlipGap || 380;
    const outlierPause = outlierId ? 700 : 0;

    revealOrder.forEach((cid, i) => {
        const isOutlier = cid === outlierId;
        // Outlier gets the extra dramatic pause before its flip
        const delay = i * flipGap + (isOutlier ? outlierPause : 0);

        setTimeout(() => {
            const badge = document.querySelector('[data-connection-id="' + cid + '"]');
            if (!badge) return;
            badge.classList.add('poker-flip');

            if (useSuspense && votes[cid]) {
                _slotMachineReveal(badge, votes[cid], slotMs, () => {
                    badge.classList.remove('poker-flip');
                    _emitRevealParticles(badge, cs);
                });
            } else {
                setTimeout(() => {
                    badge.classList.remove('poker-flip');
                    const voteSpan = badge.querySelector('.vote-hidden, .vote-waiting');
                    if (voteSpan && votes[cid]) {
                        voteSpan.className = 'participant-vote';
                        voteSpan.textContent = votes[cid];
                    }
                    _emitRevealParticles(badge, cs);
                }, 225);
            }
        }, delay);
    });

    // Supernova fires after all cards have landed
    if (stats && stats.isConsensus && cs.consensusSupernova !== false) {
        const totalMs = revealOrder.length * flipGap + slotMs + 300;
        setTimeout(() => {
            if (typeof triggerConsensusSupernova === 'function') triggerConsensusSupernova();
        }, totalMs);
    }
}

function _slotMachineReveal(badge, finalValue, duration, onComplete) {
    const voteSpan = badge.querySelector('.vote-hidden, .vote-waiting, .participant-vote');
    if (!voteSpan) { if (onComplete) onComplete(); return; }

    voteSpan.className = 'participant-vote slot-cycling';
    const pool = currentEstimateValues.length > 1 ? currentEstimateValues : ['1','2','3','5','8','13'];
    const totalCycles = Math.max(8, Math.round(duration / 75));
    let cycle = 0;

    const tick = () => {
        cycle++;
        if (cycle >= totalCycles) {
            voteSpan.textContent = finalValue;
            voteSpan.className   = 'participant-vote slot-landed';
            setTimeout(() => {
                voteSpan.classList.remove('slot-landed');
                if (onComplete) onComplete();
            }, 160);
            return;
        }
        voteSpan.textContent = pool[Math.floor(Math.random() * pool.length)];
        // Ease-out: starts at ~50ms, slows to ~250ms near the end
        const t = cycle / totalCycles;
        const delay = 50 + t * t * 250;
        setTimeout(tick, delay);
    };
    tick();
}

function _emitRevealParticles(badge, cs) {
    if (cs.revealParticles !== false && typeof confetti !== 'undefined') {
        const r = badge.getBoundingClientRect();
        const type = cs.revealParticleType || 'star';
        // O5: resolve shapes — mixed uses all 3 built-ins; emoji uses shapeFromText
        let shapes;
        if (typeof _resolveParticleShapes === 'function') {
            shapes = _resolveParticleShapes(type, cs.revealParticleEmoji);
        } else if (type === 'mixed') {
            shapes = ['star', 'circle', 'square'];
        } else {
            shapes = [type === 'emoji' ? 'star' : type];
        }
        confetti({
            particleCount: cs.revealParticleCount || 8,
            spread: 50,
            startVelocity: 18,
            decay: 0.88,
            scalar: type === 'emoji' ? 2 : 1,
            origin: {
                x: (r.left + r.width / 2) / window.innerWidth,
                y: (r.top  + r.height / 2) / window.innerHeight
            },
            shapes: shapes,
            colors: ['#ffd700', '#ff6b6b', '#00ff88', '#ffffff', '#00cfff']
        });
    }
}

// ============================================================
// Confidence Indicator
// ============================================================
function castConfidence(level) {
    connection.invoke('CastConfidence', level).catch(() => {});
    _updateConfidenceUI(level);
}

function _updateConfidenceUI(level) {
    document.querySelectorAll('#confidenceSelector .conf-btn').forEach((btn, i) => {
        btn.classList.toggle('active', i < level);
    });
}

// ============================================================
// Sound receive settings
// ============================================================
var _SOUND_RECEIVE_KEY = 'es_soundReceiveSettings';
function _getSoundReceiveSettings() {
    try { return Object.assign({ receive: true, subtitle: true }, JSON.parse(localStorage.getItem(_SOUND_RECEIVE_KEY) || '{}')); }
    catch(e) { return { receive: true, subtitle: true }; }
}
function saveSoundReceiveSettings() {
    var recv = document.getElementById('sound-receive-enabled');
    var sub  = document.getElementById('sound-show-subtitle');
    localStorage.setItem(_SOUND_RECEIVE_KEY, JSON.stringify({
        receive:  !!(recv && recv.checked),
        subtitle: !!(sub  && sub.checked)
    }));
    var subWrap = document.getElementById('sound-subtitle-wrap');
    if (subWrap) subWrap.style.display = (recv && recv.checked) ? 'none' : '';
}
function populateSoundReceiveSection() {
    var s = _getSoundReceiveSettings();
    var recv = document.getElementById('sound-receive-enabled');
    if (recv) recv.checked = s.receive !== false;
    var sub = document.getElementById('sound-show-subtitle');
    if (sub) sub.checked = s.subtitle !== false;
    var subWrap = document.getElementById('sound-subtitle-wrap');
    if (subWrap) subWrap.style.display = s.receive !== false ? 'none' : '';
}
function _showSoundSubtitle(soundId, senderName) {
    var icons = { bell: '🔔', fanfare: '🎉', drumroll: '🥁', airhorn: '📯' };
    var icon = icons[soundId] || (soundId.startsWith('custom:') ? '🎵' : '🔊');
    var label = soundId.startsWith('custom:') ? soundId.slice(7) : (soundId.charAt(0).toUpperCase() + soundId.slice(1));
    var toast = document.createElement('div');
    toast.style.cssText = 'position:fixed;bottom:90px;left:50%;transform:translateX(-50%);'
        + 'background:rgba(30,30,30,0.88);color:#fff;padding:6px 16px;border-radius:20px;'
        + 'font-size:0.85rem;z-index:9000;pointer-events:none;white-space:nowrap;'
        + 'animation:sea-popup-in 0.3s ease-out forwards;';
    toast.textContent = icon + ' ' + senderName + ' played ' + label;
    document.body.appendChild(toast);
    setTimeout(function() { if (toast.parentNode) toast.parentNode.removeChild(toast); }, 2800);
}

// ============================================================
// Custom Sounds
// ============================================================
var _customSounds = {};
var _CUSTOM_SOUNDS_KEY = 'es_customSounds';

function _loadCustomSounds() {
    try { _customSounds = JSON.parse(localStorage.getItem(_CUSTOM_SOUNDS_KEY) || '{}'); } catch(e) { _customSounds = {}; }
}
function _saveCustomSounds() {
    try { localStorage.setItem(_CUSTOM_SOUNDS_KEY, JSON.stringify(_customSounds)); } catch(e) {}
}

function addCustomSoundSlot() {
    var list = document.getElementById('custom-sounds-list');
    if (!list) return;
    var existing = list.querySelectorAll('.custom-sound-slot').length;
    if (existing >= 3) return;
    var slotId = 'custom' + (existing + 1);
    var slot = document.createElement('div');
    slot.className = 'custom-sound-slot d-flex align-items-center gap-2 mt-2';
    slot.dataset.slotId = slotId;
    var saved = _customSounds[slotId];
    slot.innerHTML = '<span class="small text-muted" style="min-width:60px;">' + slotId + '</span>'
        + (saved ? '<span class="small text-success">✓ ' + escHtml(saved.label || slotId) + '</span>' : '<span class="small text-muted">No file</span>')
        + '<input type="file" accept="audio/*" style="display:none;" />'
        + '<button type="button" class="btn btn-outline-secondary btn-sm" style="font-size:0.7rem;padding:1px 7px;">📂 Choose</button>'
        + (saved ? '<button type="button" class="btn btn-outline-primary btn-sm" style="font-size:0.7rem;padding:1px 7px;" data-action-click="play-custom-slot">▶ Play</button>'
                 + '<button type="button" class="btn btn-outline-success btn-sm" style="font-size:0.7rem;padding:1px 7px;" data-action-click="broadcast-custom-slot">📡 Broadcast</button>' : '')
        + (saved ? '<button type="button" class="btn btn-outline-danger btn-sm" style="font-size:0.7rem;padding:1px 7px;" data-action-click="remove-custom-slot">✕</button>' : '');
    var fileInput = slot.querySelector('input[type=file]');
    var chooseBtn = slot.querySelector('button');
    chooseBtn.onclick = function() { fileInput.click(); };
    fileInput.onchange = function() {
        var file = fileInput.files[0];
        if (!file) return;
        if (file.size > 600_000) { alert('File too large (max ~600KB). Please use a shorter clip.'); return; }
        var reader = new FileReader();
        reader.onload = function(ev) {
            var base64 = ev.target.result;
            _validateAudioDuration(base64, function(ok, dur) {
                if (!ok) { alert('Audio too long (' + Math.round(dur) + 's). Max 5 seconds.'); return; }
                var label = file.name.replace(/\.[^.]+$/, '').slice(0, 20);
                _customSounds[slotId] = { label: label, data: base64 };
                _saveCustomSounds();
                renderCustomSoundSlots();
            });
        };
        reader.readAsDataURL(file);
    };
    list.appendChild(slot);
}
function renderCustomSoundSlots() {
    var list = document.getElementById('custom-sounds-list');
    if (!list) return;
    list.innerHTML = '';
    _loadCustomSounds();
    var keys = Object.keys(_customSounds);
    for (var i = 0; i < Math.max(keys.length, 0); i++) {
        var slotId = 'custom' + (i + 1);
        if (!_customSounds[slotId]) continue;
        var saved = _customSounds[slotId];
        var slot = document.createElement('div');
        slot.className = 'custom-sound-slot d-flex align-items-center gap-2 mt-2';
        slot.dataset.slotId = slotId;
        var sid = slotId;
        slot.innerHTML = '<span class="small text-muted" style="min-width:60px;">' + sid + '</span>'
            + '<span class="small text-success flex-grow-1">✓ ' + (saved.label || sid) + '</span>'
            + '<button type="button" class="btn btn-outline-primary btn-sm" style="font-size:0.7rem;padding:1px 7px;">▶ Play</button>'
            + '<button type="button" class="btn btn-outline-success btn-sm" style="font-size:0.7rem;padding:1px 7px;">📡 Broadcast</button>'
            + '<button type="button" class="btn btn-outline-danger btn-sm" style="font-size:0.7rem;padding:1px 7px;">✕</button>';
        (function(s) {
            slot.querySelectorAll('button')[0].onclick = function() { playCustomSoundLocal(s); };
            slot.querySelectorAll('button')[1].onclick = function() { broadcastCustomSound(s); };
            slot.querySelectorAll('button')[2].onclick = function() { removeCustomSound(s); };
        })(sid);
        list.appendChild(slot);
    }
    var addBtn = document.getElementById('custom-sound-add-btn');
    if (addBtn) addBtn.style.display = keys.length >= 3 ? 'none' : '';
}
function playCustomSoundLocal(slotId) {
    var s = _customSounds[slotId];
    if (!s || !s.data) return;
    try { new Audio(s.data).play().catch(() => {}); } catch(e) {}
}
function broadcastCustomSound(slotId) {
    var s = _customSounds[slotId];
    if (!s || !s.data) return;
    try { new Audio(s.data).play().catch(() => {}); } catch(e) {}
    if (typeof connection !== 'undefined' && connection.state === 'Connected') {
        connection.invoke('TriggerCustomSound', s.data, s.label || slotId).catch(() => {});
    }
}
function removeCustomSound(slotId) {
    delete _customSounds[slotId];
    // Re-pack to keep keys contiguous
    var vals = Object.values(_customSounds);
    _customSounds = {};
    vals.forEach(function(v, i) { _customSounds['custom' + (i + 1)] = v; });
    _saveCustomSounds();
    renderCustomSoundSlots();
}
function _validateAudioDuration(base64, cb) {
    try {
        var AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) { cb(true, 0); return; }
        var ctx = new AudioCtx();
        // Convert base64 data URL to ArrayBuffer
        var parts = base64.split(',');
        var raw = atob(parts[1]);
        var buf = new Uint8Array(raw.length);
        for (var i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i);
        ctx.decodeAudioData(buf.buffer, function(decoded) {
            ctx.close();
            cb(decoded.duration <= 5, decoded.duration);
        }, function() { ctx.close(); cb(true, 0); });
    } catch(e) { cb(true, 0); }
}

// ============================================================
// Soundboard
// ============================================================
function playSound(soundId) {
    _playSoundLocal(soundId);
    const broadcast = document.getElementById('soundBroadcastCheck');
    if (broadcast && broadcast.checked) {
        connection.invoke('TriggerSound', soundId).catch(() => {});
    }
}

function _playSoundLocal(soundId) {
    try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        switch (soundId) {
            case 'fanfare':   _soundFanfare(ctx);  break;
            case 'drumroll':  _soundDrumroll(ctx); break;
            case 'bell':      _soundBell(ctx);     break;
            case 'airhorn':   _soundAirhorn(ctx);  break;
        }
        setTimeout(() => ctx.close(), 2500);
    } catch (e) {}
}

function _soundBell(ctx) {
    const osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.connect(gain); gain.connect(ctx.destination);
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(440, ctx.currentTime + 0.5);
    gain.gain.setValueAtTime(0.3, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 1.2);
    osc.start(ctx.currentTime); osc.stop(ctx.currentTime + 1.2);
}

function _soundFanfare(ctx) {
    [523, 659, 784, 1047].forEach((freq, i) => {
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.connect(gain); gain.connect(ctx.destination);
        osc.type = 'square';
        osc.frequency.setValueAtTime(freq, ctx.currentTime);
        const t = ctx.currentTime + i * 0.13;
        gain.gain.setValueAtTime(0, t);
        gain.gain.linearRampToValueAtTime(0.12, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
        osc.start(t); osc.stop(t + 0.35);
    });
}

function _soundDrumroll(ctx) {
    for (let i = 0; i < 14; i++) {
        const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.04), ctx.sampleRate);
        const data = buf.getChannelData(0);
        for (let j = 0; j < data.length; j++) data[j] = Math.random() * 2 - 1;
        const src = ctx.createBufferSource(), gain = ctx.createGain();
        src.buffer = buf;
        src.connect(gain); gain.connect(ctx.destination);
        const t = ctx.currentTime + i * 0.07;
        gain.gain.setValueAtTime(0.1, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.04);
        src.start(t); src.stop(t + 0.04);
    }
}

function _soundAirhorn(ctx) {
    const osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.connect(gain); gain.connect(ctx.destination);
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(130, ctx.currentTime);
    osc.frequency.linearRampToValueAtTime(85, ctx.currentTime + 0.7);
    gain.gain.setValueAtTime(0.18, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.75);
    osc.start(ctx.currentTime); osc.stop(ctx.currentTime + 0.75);
}

// ============================================================
// Test helpers (settings modal) — room-specific only
// Generic test functions (testHotCold, testVoteDist, etc.) live in site.js
// ============================================================
function testConfidenceIndicator() {
    var sel = document.getElementById('confidenceSelector');
    if (!sel) return;
    var orig = sel.style.cssText;
    sel.style.cssText = 'display:block;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:2000;';
    setTimeout(function() { sel.style.cssText = orig; sel.style.display = 'none'; }, 3000);
}

function testSoundboard() {
    _playSoundLocal('bell');
    setTimeout(function() { _playSoundLocal('fanfare'); }, 800);
    setTimeout(function() { _playSoundLocal('drumroll'); }, 1600);
}

// ============================================================
// V1: Sidebar resize handle
// ============================================================
(function() {
    var handle = document.getElementById('sidebar-resize-handle');
    if (!handle) return;
    var dragging = false, startX, startW;
    var panel = document.getElementById('storiesPanel');
    var MIN_W = 80, NARROW_THRESHOLD = 160;
    function maxW() { return Math.floor(window.innerWidth * 0.4); }
    function applyWidth(w) {
        document.documentElement.style.setProperty('--sidebar-width', w + 'px');
        var storiesPanel = document.querySelector('.stories-panel');
        if (storiesPanel) storiesPanel.classList.toggle('narrow', w < NARROW_THRESHOLD);
    }
    handle.addEventListener('mousedown', function(e) {
        dragging = true; startX = e.clientX; startW = panel.offsetWidth;
        document.body.style.cursor = 'ew-resize'; document.body.style.userSelect = 'none';
        e.preventDefault();
    });
    document.addEventListener('mousemove', function(e) {
        if (!dragging) return;
        var w = Math.max(MIN_W, Math.min(maxW(), startW + (e.clientX - startX)));
        applyWidth(w);
    });
    document.addEventListener('mouseup', function() {
        if (!dragging) return;
        dragging = false;
        document.body.style.cursor = ''; document.body.style.userSelect = '';
        var w = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width'));
        if (w >= MIN_W) localStorage.setItem('es_sidebarWidth', w);
    });
    var saved = parseInt(localStorage.getItem('es_sidebarWidth'));
    if (saved >= MIN_W) applyWidth(saved);
})();

// ============================================================
// Controls panel width resize handle (mirrors sidebar resize)
// ============================================================
(function() {
    var handle = document.getElementById('controls-resize-handle');
    if (!handle) return;
    var col = document.querySelector('.room-col-right');
    var dragging = false, startX, startW;
    var MIN_W = 140;
    function maxW() { return Math.floor(window.innerWidth * 0.4); }
    function applyWidth(w) {
        w = Math.max(MIN_W, Math.min(maxW(), w));
        document.documentElement.style.setProperty('--controls-width', w + 'px');
    }
    handle.addEventListener('mousedown', function(e) {
        if (!col) return;
        dragging = true;
        startX = e.clientX;
        startW = col.offsetWidth;
        document.body.style.cursor = 'ew-resize';
        document.body.style.userSelect = 'none';
        e.preventDefault();
    });
    document.addEventListener('mousemove', function(e) {
        if (!dragging) return;
        // Handle is on the left edge — dragging left widens, dragging right narrows
        applyWidth(startW - (e.clientX - startX));
    });
    document.addEventListener('mouseup', function() {
        if (!dragging) return;
        dragging = false;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        var w = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--controls-width'));
        if (w >= MIN_W) localStorage.setItem('es_controlsWidth', w);
    });
    var saved = parseInt(localStorage.getItem('es_controlsWidth'));
    if (saved >= MIN_W) applyWidth(saved);
})();

// ============================================================
// Stories panel collapse/expand (persisted) — mirrors AK1 Controls
// ============================================================
function _setStoriesCollapsed(collapsed) {
    var panel = document.getElementById('storiesPanel');
    var layout = document.getElementById('roomLayout');
    if (panel)  panel.classList.toggle('collapsed', collapsed);
    if (layout) layout.classList.toggle('stories-collapsed', collapsed);
    var icon = document.getElementById('storiesToggleIcon');
    // ⟨ when expanded (click to collapse left), ⟩ when collapsed (click to expand right)
    if (icon) icon.textContent = collapsed ? '⟩' : '⟨';
}
function toggleStoriesPanel() {
    var panel = document.getElementById('storiesPanel');
    var collapsed = panel ? !panel.classList.contains('collapsed') : true;
    _setStoriesCollapsed(collapsed);
    localStorage.setItem('es_storiesPanelCollapsed', collapsed ? '1' : '0');
}
window.toggleStoriesPanel = toggleStoriesPanel;
(function() {
    if (localStorage.getItem('es_storiesPanelCollapsed') === '1') _setStoriesCollapsed(true);
})();

// ============================================================
// AK1: Controls panel collapse/expand (persisted)
// ============================================================
function _setControlsCollapsed(collapsed) {
    var panel = document.querySelector('.controls-panel');
    var layout = document.getElementById('roomLayout');
    if (panel) panel.classList.toggle('collapsed', collapsed);
    if (layout) layout.classList.toggle('controls-collapsed', collapsed);
    var icon = document.getElementById('controlsToggleIcon');
    if (icon) icon.textContent = collapsed ? '⟨' : '⟩';
}
function toggleControlsPanel() {
    var panel = document.querySelector('.controls-panel');
    var collapsed = panel ? !panel.classList.contains('collapsed') : true;
    _setControlsCollapsed(collapsed);
    localStorage.setItem('es_controlsPanelCollapsed', collapsed ? '1' : '0');
}
(function() {
    if (localStorage.getItem('es_controlsPanelCollapsed') === '1') _setControlsCollapsed(true);
})();

// ============================================================
// Games menu collapse/expand (persisted)
// ============================================================
function _setGamesMenuCollapsed(collapsed) {
    var section = document.getElementById('games-menu-section');
    if (section) section.classList.toggle('collapsed', collapsed);
}
function _applyPlanningOnly(enabled) {
    const changed = document.body.classList.contains('planning-only') !== enabled;
    roomState.planningOnly = enabled;
    document.body.classList.toggle('planning-only', enabled);
    const check = document.getElementById('planningOnlyCheck');
    if (check) check.checked = enabled;
    if (changed) window.RoomScene?.ensureStarted();
    _roomMirrorSync();
}

function _applyReflectionBoard(code) {
    roomState.reflectionBoardCode = code || null;
    const link = document.getElementById('reflectionBoardLink');
    if (!link) return;
    const home = link.dataset.home.replace(/\/?$/, '/');
    link.href = code ? new URL('b/' + encodeURIComponent(code), home).href : home;
    link.textContent = code ? 'Open linked retro board' : 'Reflection Station';
    const create = document.getElementById('reflectionBoardCreate');
    if (create) create.textContent = code ? 'Open as facilitator' : 'Create retro board';
}

document.getElementById('reflectionBoardCreate')?.addEventListener('click', () => {
    if (!roomState.isHost) return;
    const button = document.getElementById('reflectionBoardCreate');
    const dialog = _f11Modal('Reflection Station',
        '<p data-reflection-status>Opening the board…</p><a hidden class="btn btn-primary" data-reflection-open target="_blank" rel="noopener noreferrer">Open as facilitator</a>',
        []);
    const status = dialog.querySelector('[data-reflection-status]');
    const link = dialog.querySelector('[data-reflection-open]');
    button.disabled = true;
    connection.invoke('CreateReflectionBoard').then(url => {
        link.href = url;
        link.hidden = false;
        status.textContent = 'The board is linked in the room. This facilitator link is private and expires in a few minutes.';
    }).catch(error => {
        status.textContent = error.message || 'Could not open a Reflection Station board.';
    }).finally(() => { button.disabled = false; });
});

document.getElementById('reflectionBoardSettings')?.addEventListener('click', () => {
    if (!roomState.isHost) return;
    const dialog = _f11Modal('Link Reflection Station board',
        '<label class="form-label">Public board code<input class="form-control" maxlength="8" placeholder="Eight characters"></label>' +
        '<div class="form-text">Leave the field empty to clear the link.</div><p class="small mt-2 mb-0" data-status></p>', [{
            label: 'Save', cls: 'btn-primary', onClick(host) {
                const button = host.querySelector('[data-f11-btn]');
                button.disabled = true;
                const status = host.querySelector('[data-status]');
                connection.invoke('SetReflectionBoard', host.querySelector('input').value)
                    .then(() => { status.textContent = 'Room link updated.'; })
                    .catch(error => { status.textContent = error.message || 'Could not update the link.'; })
                    .finally(() => { button.disabled = false; });
                return false;
            }
        }]);
    dialog.querySelector('input').value = roomState.reflectionBoardCode || '';
});

document.getElementById('planningOnlyCheck')?.addEventListener('change', async event => {
    const enabled = event.target.checked;
    event.target.checked = !!roomState.planningOnly;
    if (roomState.isHost && connection) {
        try { await connection.invoke('SetPlanningOnly', enabled); }
        catch (error) { _showToastAD(error.message || 'Could not update room mode.', 'warning'); }
    }
});

function toggleGamesMenu() {
    var section = document.getElementById('games-menu-section');
    var collapsed = section ? !section.classList.contains('collapsed') : true;
    _setGamesMenuCollapsed(collapsed);
    localStorage.setItem('es_gamesMenuCollapsed', collapsed ? '1' : '0');
}
window.toggleGamesMenu = toggleGamesMenu;
(function() {
    // Collapsed by default (the markup starts collapsed); expand only if the user opened it.
    _setGamesMenuCollapsed(localStorage.getItem('es_gamesMenuCollapsed') !== '0');
})();

// ============================================================
// AD — Host + Settings Lock + Participant Messaging
// ============================================================

// AD1/AD2 — Apply host-awareness and lock-mode UI
function _applyHostLockUI() {
    var lockMode = roomState.settingsLockMode;
    var isHost = roomState.isHost;

    // Host-only elements (lock selector)
    document.querySelectorAll('[data-host-only]').forEach(function(el) {
        el.style.display = isHost ? '' : 'none';
    });

    // Sync host lock selector value
    var sel = document.getElementById('settingsLockSelect');
    if (sel && sel.value !== lockMode) sel.value = lockMode;

    // Room-setting containers: hide in 'hidden' mode; disable in 'hostonly' mode
    document.querySelectorAll('[data-room-setting]').forEach(function(container) {
        if (lockMode === 'hidden' && !isHost) {
            container.style.display = 'none';
            return;
        }
        container.style.display = '';
        var canEdit = isHost || lockMode === 'none' || lockMode === 'ask';
        // Apply disabled to any interactive child elements
        container.querySelectorAll('input, select, button').forEach(function(ctrl) {
            if (canEdit) { ctrl.removeAttribute('disabled'); }
            else { ctrl.setAttribute('disabled', 'disabled'); }
        });
        // Also handle when the container itself is a button
        if (container.tagName === 'BUTTON' || container.tagName === 'INPUT' || container.tagName === 'SELECT') {
            if (canEdit) { container.removeAttribute('disabled'); }
            else { container.setAttribute('disabled', 'disabled'); }
        }
        container.classList.toggle('room-setting-locked', !canEdit);
    });

    // Update host crown on participant badges
    document.querySelectorAll('.participant-badge[data-connection-id]').forEach(function(badge) {
        badge.classList.toggle('is-host', badge.dataset.connectionId === roomState.hostConnectionId);
    });
}

// AD2 — Set settings lock mode (host-only, called from settings UI)
async function setSettingsLock(mode) {
    try { await connection.invoke('SetSettingsLock', mode); } catch(e) { console.error(e); }
}

// AD1 — Transfer host to another participant (host-only)
async function transferHost(targetConnectionId) {
    try { await connection.invoke('TransferHost', targetConnectionId); } catch(e) { console.error(e); }
}

// AD3 — Gate room-setting invocations through the lock mode
async function _invokeRoomSetting(settingKey, valueJson, directInvokeFn) {
    if (roomState.isHost || roomState.settingsLockMode === 'none') {
        try { await directInvokeFn(); } catch(e) { console.error(e); }
        return;
    }
    if (roomState.settingsLockMode === 'ask') {
        try {
            await connection.invoke('RequestSettingChange', settingKey, valueJson);
            _showToastAD('⏳ Request sent to host for approval', 'info');
        } catch(e) { console.error(e); }
        return;
    }
    // hostonly / hidden — should be disabled in UI, but guard defensively
    _showToastAD('🔒 Only the host can change room settings', 'warning');
}

// AD3 — Host approval toast (shown to host when a non-host requests a change)
function _showHostApprovalToast(requestId, requesterName, settingLabel) {
    var toast = document.createElement('div');
    toast.className = 'host-approval-toast';
    toast.dataset.requestId = requestId;
    toast.innerHTML =
        '<div style="margin-bottom:6px"><strong>' + escHtml(requesterName) + '</strong> wants to change <em>' + escHtml(settingLabel) + '</em></div>' +
        '<div class="d-flex gap-2">' +
        '<button class="btn btn-xs btn-success py-0" data-action-click="approve-room-setting" data-request="' + escHtml(requestId) + '">✅ Approve</button>' +
        '<button class="btn btn-xs btn-danger py-0" data-action-click="deny-room-setting" data-request="' + escHtml(requestId) + '">❌ Deny</button>' +
        '</div>';
    document.body.appendChild(toast);
    setTimeout(function() { if (toast.parentNode) toast.remove(); }, 30000);
}
async function _approveSettingChange(requestId, approved) {
    try {
        await connection.invoke('ApproveSettingChange', requestId, approved);
        document.querySelectorAll('.host-approval-toast[data-request-id="' + requestId + '"]')
            .forEach(function(t) { t.remove(); });
    } catch(e) { console.error(e); }
}

// AD5 — Room creation setup prompt (shown to host when alone in room)
function _showHostSetupPrompt() {
    if (roomState.settingsLockMode && roomState.settingsLockMode !== 'none') return;
    if (document.getElementById('host-setup-modal')) return; // already shown
    var modal = document.createElement('div');
    modal.id = 'host-setup-modal';
    modal.className = 'host-setup-modal-backdrop';
    modal.innerHTML =
        '<div class="host-setup-modal-box">' +
        '<div class="host-setup-title">👑 You\'re the host!</div>' +
        '<p class="host-setup-desc">Choose how other participants can change room settings (estimate set, auto-reveal, ghost mode, etc.)</p>' +
        '<div class="host-setup-options">' +
        '<button class="host-setup-opt" data-action-click="choose-room-lock" data-mode="none">🔓 <strong>No Lock</strong><br><small>Anyone can change room settings</small></button>' +
        '<button class="host-setup-opt" data-action-click="choose-room-lock" data-mode="ask">🙋 <strong>Ask First</strong><br><small>Changes need your approval</small></button>' +
        '<button class="host-setup-opt" data-action-click="choose-room-lock" data-mode="hostonly">🔒 <strong>Host Only</strong><br><small>Others see settings but can\'t change</small></button>' +
        '<button class="host-setup-opt" data-action-click="choose-room-lock" data-mode="hidden">🙈 <strong>Hidden</strong><br><small>Only you see room settings</small></button>' +
        '</div>' +
        '<button class="host-setup-skip" data-action-click="choose-room-lock" data-mode="none">Skip (No Lock)</button>' +
        '</div>';
    document.body.appendChild(modal);
}
async function _applyHostSetup(mode) {
    var modal = document.getElementById('host-setup-modal');
    if (modal) modal.remove();
    await setSettingsLock(mode);
}

// AD6 — Participant right-click context menu
function _showParticipantContextMenu(e, connectionId, name) {
    e.preventDefault();
    _closeParticipantCtxMenu();

    var items = [];
    if (roomState.isHost && connectionId !== myConnectionId) {
        items.push({ label: '👑 Transfer Host', action: function() { transferHost(connectionId); } });
        items.push({ label: '🚷 Remove from room', action: function() { kickParticipant(connectionId, name); } });
        items.push({ type: 'sep' });
    }
    items.push({ label: '📨 Private Message', action: function() { _openPrivateMessageInput(connectionId, name); } });
    items.push({ label: '😄 Send Emoji',      action: function() { _openEmojiSendPicker(connectionId, name); } });
    items.push({ label: '🔊 Send Sound',      action: function() { _openSoundSendMenu(connectionId, name); } });
    if (connectionId !== myConnectionId) {
        items.push({ type: 'sep' });
        items.push({ label: '🚪 Ask if still here', action: function() { askParticipantLeave(connectionId, name); } });
    }

    var menu = document.createElement('ul');
    menu.id = 'participant-ctx-menu';
    menu.className = 'participant-context-menu';
    items.forEach(function(item) {
        var li = document.createElement('li');
        if (item.type === 'sep') {
            li.className = 'ctx-sep';
        } else {
            li.textContent = item.label;
            li.addEventListener('click', function() { _closeParticipantCtxMenu(); item.action(); });
        }
        menu.appendChild(li);
    });
    document.body.appendChild(menu);

    // Position near cursor, keep in viewport
    var mw = menu.offsetWidth, mh = menu.offsetHeight;
    menu.style.left = Math.min(e.clientX, window.innerWidth - mw - 8) + 'px';
    menu.style.top  = Math.min(e.clientY, window.innerHeight - mh - 8) + 'px';

    setTimeout(function() {
        document.addEventListener('click', _closeParticipantCtxMenu, { once: true });
    }, 0);
}
function _closeParticipantCtxMenu() {
    var m = document.getElementById('participant-ctx-menu');
    if (m) m.remove();
}

// ============================================================
// Remove-user flow (host kick / "ask to leave" / idle handled server-side)
// ============================================================

// Host-only: immediately remove a participant (with a quick confirm to avoid misclicks).
async function kickParticipant(connectionId, name) {
    if (!roomState.isHost) return;
    if (!confirm('Remove ' + (name || 'this participant') + ' from the room?')) return;
    try { await connection.invoke('RemoveParticipant', connectionId); } catch (e) { console.error(e); }
}

// Anyone: ping a participant asking if they're still there.
async function askParticipantLeave(connectionId, name) {
    try { await connection.invoke('RequestLeave', connectionId); } catch (e) { console.error(e); }
}

// Shown to the target of a leave request. Yes -> leave, No -> stay; if they don't answer before
// the countdown ends, the server removes them (or transfers host if they are the host).
function _showLeaveRequestDialog(requestId, requesterName, timeoutSeconds) {
    _closeLeaveRequestDialog();
    var secs = timeoutSeconds || 60;
    var backdrop = document.createElement('div');
    backdrop.id = 'leave-request-modal';
    backdrop.className = 'host-setup-modal-backdrop';
    backdrop.innerHTML =
        '<div class="host-setup-modal-box" style="max-width:380px;">' +
        '<div class="host-setup-title">🚪 Are you still there?</div>' +
        '<p class="host-setup-desc"><strong>' + escHtml(requesterName) + '</strong> asked if you want to leave the room.<br>' +
        'Do you want to leave?</p>' +
        '<div class="d-flex gap-2 justify-content-center mb-2">' +
        '<button class="btn btn-danger" data-action-click="confirm-room-leave" data-request="' + escHtml(requestId) + '">🚪 Yes, leave</button>' +
        '<button class="btn btn-success" data-action-click="decline-room-leave" data-request="' + escHtml(requestId) + '">✋ No, I\'m staying</button>' +
        '</div>' +
        '<div class="small text-muted">Auto-removed in <strong id="leave-countdown">' + secs + '</strong>s if you don\'t respond.</div>' +
        '</div>';
    document.body.appendChild(backdrop);

    var remaining = secs;
    backdrop._timer = setInterval(function () {
        remaining--;
        var el = document.getElementById('leave-countdown');
        if (el) el.textContent = Math.max(0, remaining);
        if (remaining <= 0) { _closeLeaveRequestDialog(); } // server removes us shortly after
    }, 1000);
}

function _closeLeaveRequestDialog() {
    var m = document.getElementById('leave-request-modal');
    if (!m) return;
    if (m._timer) clearInterval(m._timer);
    m.remove();
}

async function _respondLeave(requestId, willLeave) {
    _closeLeaveRequestDialog();
    try { await connection.invoke('RespondLeave', requestId, willLeave); } catch (e) { console.error(e); }
}

// We were removed (kicked / accepted leave / timed out / idle). Show why, then return to lobby.
// C6: uses the non-blocking toast instead of alert() — a blocking dialog here can freeze the
// tab (e.g. if it fires while another modal/prompt already has focus) and is jarring for
// something as routine as an idle timeout.
function _handleRemovedFromRoom(reason) {
    var msgMap = {
        removed:    'You were removed from the room by the host.',
        left:       'You left the room.',
        timeout:    'You were removed from the room (no response to the "are you there?" prompt).',
        idle:       'You were removed from the room after 2 hours of inactivity.',
        superseded: 'Someone else joined this room using your display name, so this session was disconnected.'
    };
    try { if (connection) connection.stop(); } catch (e) {}
    _showToastAD(msgMap[reason] || 'You have been removed from the room.', 'warning');
    setTimeout(function () { window.location.href = '/'; }, 2500);
}

async function setLeaveTimeout(seconds) {
    try { await connection.invoke('SetLeaveTimeout', parseInt(seconds, 10)); } catch (e) { console.error(e); }
}

function _syncLeaveTimeoutSelect() {
    var sel = document.getElementById('leaveTimeoutSelect');
    if (sel && String(roomState.leaveRequestTimeoutSeconds)) {
        sel.value = String(roomState.leaveRequestTimeoutSeconds || 60);
    }
}

// AD7 — Private message
function _openPrivateMessageInput(connectionId, name) {
    var msg = prompt('Private message to ' + name + ':');
    if (msg && msg.trim()) {
        connection.invoke('SendPrivateMessage', connectionId, msg.trim()).catch(console.error);
    }
}
function _showPrivateMessageToast(senderName, message) {
    var toast = document.createElement('div');
    toast.className = 'private-msg-toast';
    toast.innerHTML =
        '<div class="pm-header">🔒 Private from <strong>' + escHtml(senderName) + '</strong></div>' +
        '<div class="pm-body">' + escHtml(message) + '</div>' +
        '<button class="pm-close" data-action-click="close-private-message">✕</button>';
    document.body.appendChild(toast);
    setTimeout(function() { if (toast.parentNode) toast.remove(); }, 15000);
}

// AD8 — Send emoji privately
function _openEmojiSendPicker(connectionId, name) {
    _closeParticipantCtxMenu();
    var palette = [];
    try { palette = JSON.parse(localStorage.getItem('es_reactionPalette') || '[]'); } catch(e) {}
    if (!palette.length) palette = ['👍','👏','🎉','😂','❤️','🔥','😮','💡','😄','🤣','😎','🥳','👀','💯','🙈'];

    var menu = document.createElement('div');
    menu.className = 'emoji-send-menu';
    palette.forEach(function(em) {
        var btn = document.createElement('button');
        btn.className = 'emoji-send-btn';
        btn.textContent = em;
        btn.title = 'Send ' + em + ' to ' + name;
        btn.addEventListener('click', function() {
            menu.remove();
            connection.invoke('SendPrivateReaction', connectionId, em).catch(console.error);
        });
        menu.appendChild(btn);
    });
    document.body.appendChild(menu);
    // Position at centre-bottom of screen on mobile, or near mouse on desktop
    menu.style.bottom = '80px';
    menu.style.right = '20px';
    setTimeout(function() {
        document.addEventListener('click', function h() { menu.remove(); document.removeEventListener('click', h); }, { once: true });
    }, 0);
}

// AD9 — Send sound privately
function _openSoundSendMenu(connectionId, name) {
    _closeParticipantCtxMenu();
    var sounds = [
        { id:'fanfare',  label:'🎺 Fanfare' },
        { id:'drumroll', label:'🥁 Drumroll' },
        { id:'bell',     label:'🔔 Bell' },
        { id:'airhorn',  label:'📯 Airhorn' }
    ];
    var menu = document.createElement('div');
    menu.className = 'sound-send-menu';
    sounds.forEach(function(s) {
        var btn = document.createElement('button');
        btn.className = 'sound-send-btn';
        btn.textContent = s.label;
        btn.title = 'Send ' + s.label + ' sound to ' + name;
        btn.addEventListener('click', function() {
            menu.remove();
            connection.invoke('SendSoundToParticipant', connectionId, s.id).catch(console.error);
        });
        menu.appendChild(btn);
    });
    document.body.appendChild(menu);
    menu.style.position = 'fixed';
    menu.style.bottom = '80px';
    menu.style.right = '20px';
    setTimeout(function() {
        document.addEventListener('click', function h() { menu.remove(); document.removeEventListener('click', h); }, { once: true });
    }, 0);
}

// AD — Simple toast helper (avoids dependency on external showToast)
function _showToastAD(message, type) {
    if (typeof showToast === 'function') { showToast(message, type); return; }
    var t = document.createElement('div');
    t.className = 'ad-toast ad-toast-' + (type || 'info');
    t.textContent = message;
    document.body.appendChild(t);
    setTimeout(function() { if (t.parentNode) t.remove(); }, 4000);
}

// ============================================================
// AE10: Widget Float System
// Panels float as draggable overlays (desktop ≥ 768px only).
// Drag near left/right screen edge to snap-dock into sidebars.
// Positions + visibility persisted to es_widgetLayout.
// ============================================================
var _wgtZ = 1050;
// Snap-dock threshold: within this many px of the screen edge
var _WGT_SNAP_PX = 100;

// Registered widget list (populated in _wgtRestore IIFE below)
var _wgtRegistry = [];
window._wgtRegistry = _wgtRegistry;

function _wgtGetLayout() {
    try { return JSON.parse(localStorage.getItem('es_widgetLayout') || '{}'); } catch(e) { return {}; }
}
function _wgtSaveState(id, patch) {
    var all = _wgtGetLayout();
    all[id] = Object.assign(all[id] || {}, patch);
    localStorage.setItem('es_widgetLayout', JSON.stringify(all));
}

// ── Dock zones ──────────────────────────────────────────────
// Named zones map to dedicated <div class="wgt-dock-zone"> elements in the HTML.
// Panels docked to a zone sit inside that zone div (stacked vertically).
// 'home' is special: returns element to its original placeholder position.

// Zone size persistence
function _wgtGetZoneSizes() {
    try { return JSON.parse(localStorage.getItem('es_wgtZoneSizes') || '{}'); } catch(e) { return {}; }
}
function _wgtSaveZoneSize(zoneKey, h) {
    var all = _wgtGetZoneSizes();
    all[zoneKey] = h;
    localStorage.setItem('es_wgtZoneSizes', JSON.stringify(all));
}
function _wgtApplyZoneSizes() {
    var all = _wgtGetZoneSizes();
    Object.keys(all).forEach(function(k) {
        var zoneId = (_WGT_ZONE_IDS || {})[k];
        if (!zoneId) return;
        var el = document.getElementById(zoneId);
        if (el && all[k]) el.style.minHeight = all[k] + 'px';
    });
}

// Attach a resize handle to a dock zone element
function _wgtInitZoneResize(zoneKey, zoneEl) {
    if (zoneEl.querySelector('.wgt-zone-rzh')) return; // already attached
    var rzh = document.createElement('div');
    rzh.className = 'wgt-zone-rzh';
    rzh.title = 'Drag to resize dock zone';
    zoneEl.appendChild(rzh);

    var resizing = false, startY = 0, startH = 0;
    rzh.addEventListener('mousedown', function(e) {
        resizing = true;
        startY = e.clientY;
        startH = zoneEl.offsetHeight;
        e.preventDefault(); e.stopPropagation();
        document.body.style.cursor = 'ns-resize';
    });
    document.addEventListener('mousemove', function(e) {
        if (!resizing) return;
        var newH = Math.max(32, startH + (e.clientY - startY));
        zoneEl.style.minHeight = newH + 'px';
    });
    document.addEventListener('mouseup', function() {
        if (!resizing) return;
        resizing = false;
        document.body.style.cursor = '';
        _wgtSaveZoneSize(zoneKey, zoneEl.offsetHeight);
    });
}

var _WGT_ZONE_IDS = {
    'L-top': 'wgt-zone-L-top',
    'L-bot': 'wgt-zone-L-bot',
    'C-top': 'wgt-zone-C-top',
    'C-bot': 'wgt-zone-C-bot',
    'R-top': 'wgt-zone-R-top',
    'R-bot': 'wgt-zone-R-bot',
    'Bot':   'wgt-zone-Bot'      // full-width strip below room layout
};

function _wgtGetZoneEl(zoneKey) {
    return zoneKey === 'home' ? null : document.getElementById(_WGT_ZONE_IDS[zoneKey]);
}

function _widgetDockToZone(srcId, zone) {
    var wrap = document.getElementById('wft_' + srcId);
    var src  = document.getElementById(srcId);
    if (!src) {
        // Panel is orphaned (lost from DOM due to prior bug) — try to recover via registry ref
        var reg = _wgtRegistry.find(function(w) { return w.id === srcId; });
        if (reg && reg._el) { src = reg._el; } else { return; }
    }

    // Resolve the zone element BEFORE detaching src. If the zone div lives inside src
    // (e.g. wgt-zone-R-top lives inside roomControlsPanel), docking there is impossible —
    // fall back to home. This prevents the panel from being orphaned.
    if (zone && zone !== 'home') {
        var zoneElPre = _wgtGetZoneEl(zone);
        if (!zoneElPre || src.contains(zoneElPre)) { zone = 'home'; }
    }

    // Detach the panel from its current container (float body or a dock zone)
    if (src.parentNode) src.parentNode.removeChild(src);
    if (wrap) wrap.remove();

    if (zone === 'home' || !zone) {
        // Return to the permanent home anchor's original position (anchor sits just before src)
        var anchor = document.getElementById('wgh_' + srcId);
        if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(src, anchor.nextSibling);
        else { var mc = document.querySelector('.main-content'); if (mc) mc.appendChild(src); }
        src.style.display = ''; src.style.opacity = '';
        // Restore controls panel collapse state that was cleared on float.
        // Use the DOM-captured state from detach time (_wasCollapsed) as the source of truth;
        // fall back to localStorage only if we don't have a captured value (e.g. page reload).
        if (srcId === 'roomControlsPanel') {
            var _cpReg2 = _wgtRegistry.find(function(w) { return w.id === 'roomControlsPanel'; });
            var shouldCollapse = (_cpReg2 && _cpReg2._wasCollapsed != null)
                ? _cpReg2._wasCollapsed
                : localStorage.getItem('es_controlsPanelCollapsed') === '1';
            if (_cpReg2) _cpReg2._wasCollapsed = null;
            _setControlsCollapsed(shouldCollapse);
        }
        // Force a synchronous layout pass — reinserting a panel can cause the browser to defer
        // scroll/overflow recalculation (scrollbar vanishes until next repaint). Reading
        // offsetHeight forces it immediately.
        void src.offsetHeight;
        _wgtSaveState(srcId, { floating: false, hidden: false, zone: 'home' });
        _wgtSyncAllGrids();
        _wgtRefreshZoneClasses();
        _wgtRenderSettingsPanel();
        return;
    }
    var zoneEl = _wgtGetZoneEl(zone);
    if (!zoneEl) { _widgetDockToZone(srcId, 'home'); return; }
    var rzh = zoneEl.querySelector('.wgt-zone-rzh');
    // Insert at a specific position (from drag-drop) or before the resize handle (append to end)
    var insertBeforeEl = arguments[2]; // optional 3rd arg from drag drop
    if (insertBeforeEl && zoneEl.contains(insertBeforeEl) && insertBeforeEl !== src) {
        zoneEl.insertBefore(src, insertBeforeEl);
    } else if (rzh) {
        zoneEl.insertBefore(src, rzh);
    } else {
        zoneEl.appendChild(src);
    }
    src.style.display = ''; src.style.opacity = '';
    _wgtSaveState(srcId, { floating: false, hidden: false, zone: zone });
    _wgtSaveZoneOrder(zoneEl); // persist the new within-zone order
    _wgtSyncAllGrids();
    _wgtRefreshZoneClasses();
    _wgtRenderSettingsPanel();
}

// Collapse/expand the CSS grid columns for the sidebar panels.
// collapsed=true → column width 0 (panel is docked to a different column or hidden with no guests).
function _wgtUpdateGridForPanel(srcId, collapsed) {
    if (srcId === 'storiesPanel') {
        var savedW = parseInt(localStorage.getItem('es_sidebarWidth')) || 260;
        document.documentElement.style.setProperty('--sidebar-width', collapsed ? '0px' : savedW + 'px');
        var rh = document.getElementById('sidebar-resize-handle');
        if (rh) rh.style.display = collapsed ? 'none' : '';
    }
    if (srcId === 'roomControlsPanel') {
        var savedCW = parseInt(localStorage.getItem('es_controlsWidth')) || 220;
        document.documentElement.style.setProperty('--controls-width', collapsed ? '0px' : savedCW + 'px');
        var crh = document.getElementById('controls-resize-handle');
        if (crh) crh.style.display = collapsed ? 'none' : '';
    }
}
// Derive the correct grid-column state from the panel's saved status.
// Rules:
//   • Hidden AND no guest panels in the column  →  collapse to 0 (column goes away)
//   • Floating                                  →  keep open (zones must be reachable as drop targets)
//   • At home or in own column zone             →  keep open
//   • Any other panel docked to an own zone     →  keep open
//   • Docked to a different column's zone       →  collapse (panel left this column)
var _WGT_COL_ZONES = { storiesPanel: ['L-top', 'L-bot'], roomControlsPanel: ['R-top', 'R-bot'] };
function _wgtSyncGrid(srcId) {
    if (srcId !== 'storiesPanel' && srcId !== 'roomControlsPanel') return;
    var ownZones = _WGT_COL_ZONES[srcId] || [];
    var st  = _wgtGetLayout()[srcId] || {};
    var zone = st.zone || 'home';
    // Home panel is "in column" when floating, at home, or in one of the column's own zones
    var homePanelInCol = !st.hidden && (st.floating || zone === 'home' || ownZones.indexOf(zone) >= 0);
    // Keep the column open if any guest panel is docked to one of this column's own zones
    var guestInCol = !homePanelInCol && _wgtRegistry.some(function(w) {
        if (w.id === srcId) return false;
        var wSt = _wgtGetLayout()[w.id] || {};
        return !wSt.hidden && !wSt.floating && ownZones.indexOf(wSt.zone || '') >= 0;
    });
    _wgtUpdateGridForPanel(srcId, !homePanelInCol && !guestInCol);
}
// Sync both sidebar column widths — call after any widget state change.
function _wgtSyncAllGrids() {
    _wgtSyncGrid('storiesPanel');
    _wgtSyncGrid('roomControlsPanel');
    _wgtSyncChatBar();
    _wgtSyncBotZone();
}
window._wgtSyncAllGrids = _wgtSyncAllGrids;

// Keep --bot-zone-height in sync so room-layout shrinks when Bot zone is occupied.
// Uses a ResizeObserver (installed once) for automatic updates when content resizes
// (e.g. chat body expanding), and reads offsetHeight directly for the initial call.
var _wgtBotObserver = null;
function _wgtSyncBotZone() {
    var botEl = document.getElementById('wgt-zone-Bot');
    if (!botEl) return;

    function _applyBotHeight() {
        // Check for real content (anything that's not the zone resize handle)
        var hasContent = Array.from(botEl.children).some(function(c) {
            return !c.classList.contains('wgt-zone-rzh');
        });
        document.documentElement.style.setProperty(
            '--bot-zone-height', hasContent ? (botEl.offsetHeight || 100) + 'px' : '0px');
    }

    // One-time ResizeObserver so height changes (chat expand/collapse) auto-update the var
    if (!_wgtBotObserver && typeof ResizeObserver !== 'undefined') {
        _wgtBotObserver = new ResizeObserver(_applyBotHeight);
        _wgtBotObserver.observe(botEl);
    }

    // Immediate set (may be 0 before layout if just docked — the observer catches the reflow)
    requestAnimationFrame(_applyBotHeight);
}
window._wgtSyncBotZone = _wgtSyncBotZone;

// Keep the room-layout height correct as chat moves between home / float / zone.
// When chat is at its home (position:fixed bottom), the room-layout must reserve 48px
// for it. When chat has left home, those 48px belong back to the room-layout.
function _wgtSyncChatBar() {
    var st = _wgtGetLayout()['chatPanel'] || {};
    var atHome = !st.hidden && !st.floating && (!st.zone || st.zone === 'home');
    document.documentElement.style.setProperty('--chat-bar-height', atHome ? '48px' : '0px');
}
window._wgtSyncChatBar = _wgtSyncChatBar;
// Add/remove the .wgt-zone-occupied class on each zone based on whether it holds a panel.
// Also clears any saved min-height for zones that just became empty, so they don't leave
// an invisible reserved gap after all panels are removed (Finding 2).
function _wgtRefreshZoneClasses() {
    Object.keys(_WGT_ZONE_IDS).forEach(function(k) {
        var el = document.getElementById(_WGT_ZONE_IDS[k]);
        if (!el) return;
        var occupied = _wgtRegistry.some(function(w) {
            var p = document.getElementById(w.id);
            return p && el.contains(p) && p.style.display !== 'none';
        });
        var wasOccupied = el.classList.contains('wgt-zone-occupied');
        el.classList.toggle('wgt-zone-occupied', occupied);
        // When the last panel leaves a zone, clear its saved min-height so the zone
        // collapses completely and doesn't leave a transparent gap.
        if (wasOccupied && !occupied) {
            el.style.minHeight = '';
            var sizes = JSON.parse(localStorage.getItem('es_wgtZoneSizes') || '{}');
            if (sizes[k] !== undefined) {
                delete sizes[k];
                localStorage.setItem('es_wgtZoneSizes', JSON.stringify(sizes));
            }
        }
    });
}

// Detach element into a floating panel
function _widgetDetach(srcId, title) {
    if (window.innerWidth < 768) return;
    if (_wgtLocked()) return;
    var src = document.getElementById(srcId);
    if (!src || document.getElementById('wft_' + srcId)) return;
    // If the controls panel is collapsed, expand it before floating — a collapsed float
    // shows an empty shell. Capture the live DOM state now (not localStorage, which may lag)
    // so it can be restored exactly when docked home again.
    if (srcId === 'roomControlsPanel') {
        var _cpReg = _wgtRegistry.find(function(w) { return w.id === 'roomControlsPanel'; });
        if (_cpReg) _cpReg._wasCollapsed = src.classList.contains('collapsed');
        _setControlsCollapsed(false);
    }
    var saved = (_wgtGetLayout()[srcId] || {});
    var rect  = src.getBoundingClientRect();
    var x = saved.x != null ? saved.x : Math.max(10, Math.round(rect.left));
    var y = saved.y != null ? saved.y : Math.max(10, Math.round(rect.top));
    var w = saved.w || null;
    var h = saved.h || null;
    // Ensure panel starts within the visible viewport (canvas coords = viewport coords when unscrolled)
    x = Math.max(0, x); y = Math.max(0, y);

    var wrap = document.createElement('div');
    wrap.className = 'wgt-float'; wrap.id = 'wft_' + srcId;
    wrap.style.cssText = 'left:' + x + 'px;top:' + y + 'px;'
        + (w ? 'width:' + w + 'px;' : '') + (h ? 'height:' + h + 'px;' : '');

    // Build dock-zone button list (second row — not a drag target)
    var zoneButtons = Object.keys(_WGT_ZONE_IDS).map(function(k) {
        var labels = { 'L-top':'◁▲','L-bot':'◁▼','C-top':'▲','C-bot':'▼','R-top':'▷▲','R-bot':'▷▼','Bot':'▼▬' };
        var tips   = { 'L-top':'Dock: left top','L-bot':'Dock: left bottom','C-top':'Dock: centre top','C-bot':'Dock: centre bottom','R-top':'Dock: right top','R-bot':'Dock: right bottom','Bot':'Dock: bottom strip' };
        return '<button class="wgt-float-btn" title="' + tips[k] + '" data-action-click="dock-panel" data-panel="' + srcId + '" data-zone="' + k + '">' + labels[k] + '</button>';
    }).join('');

    var hdr = document.createElement('div');
    hdr.className = 'wgt-float-hdr';
    // Top row (drag target) — grip + title + home + close
    var topRow = document.createElement('div');
    topRow.className = 'wgt-float-hdr-top';
    topRow.innerHTML = '<span class="wgt-float-grip" aria-hidden="true">⠿</span>'
        + '<span class="wgt-float-title">' + title + '</span>'
        + '<button class="wgt-float-btn" title="Reset to default size and bring on-screen" data-action-click="reset-panel-size" data-panel="' + srcId + '">↺</button>'
        + '<button class="wgt-float-btn wgt-dock-home" title="Dock back to home position"  data-action-click="dock-panel" data-panel="' + srcId + '" data-zone="home">⤢</button>'
        + '<button class="wgt-float-btn wgt-close-btn" title="Hide panel"                  data-action-click="hide-panel" data-panel="' + srcId + '">×</button>';
    // Bottom row (zone dock buttons — not a drag target)
    var zoneRow = document.createElement('div');
    zoneRow.className = 'wgt-float-hdr-zones';
    zoneRow.innerHTML = '<span style="font-size:0.6rem;opacity:0.6;margin-right:2px;">Dock:</span>' + zoneButtons;
    hdr.appendChild(topRow);
    hdr.appendChild(zoneRow);

    var body = document.createElement('div');
    body.className = 'wgt-float-body';

    // Resize handle (bottom-right corner)
    var rzh = document.createElement('div');
    rzh.className = 'wgt-resize-handle'; rzh.title = 'Resize panel';

    body.appendChild(src);  // moves src out of its current parent (home anchor stays put)
    wrap.appendChild(hdr); wrap.appendChild(body); wrap.appendChild(rzh);
    _wgtCanvas.appendChild(wrap); // panels live in the scrollable canvas, not body

    // In viewport-bound mode, re-clamp position once the panel has been measured
    // (offsetWidth/Height are only reliable after the element is in the DOM).
    if (!_wgtInfiniteCanvas()) {
        requestAnimationFrame(function() {
            var mw = Math.max(80, wrap.offsetWidth);
            var mh = Math.max(40, wrap.offsetHeight);
            var cx = Math.max(0, Math.min(wrap.offsetLeft, window.innerWidth  - mw));
            var cy = Math.max(0, Math.min(wrap.offsetTop,  window.innerHeight - mh));
            if (cx !== wrap.offsetLeft || cy !== wrap.offsetTop) {
                wrap.style.left = cx + 'px'; wrap.style.top = cy + 'px';
                _wgtSaveState(srcId, { floating: true, x: cx, y: cy });
            }
        });
    }

    // Save floating state BEFORE syncing the grid so the column collapses correctly
    _wgtSaveState(srcId, { floating: true, hidden: false, x: x, y: y });
    _wgtSyncGrid(srcId);
    _wgtRefreshZoneClasses();
    wrap.addEventListener('mousedown', function() { wrap.style.zIndex = ++_wgtZ; });

    // Drag — only the top row (title area) starts a drag; uses the single global controller.
    // Offsets are in canvas-space: clientX + canvas.scrollLeft gives the canvas coordinate.
    topRow.addEventListener('mousedown', function(e) {
        if (e.target.tagName === 'BUTTON') return;
        if (_wgtLocked()) return; // layout lock: prevent drag when locked
        var csl = _wgtCanvas.scrollLeft, cst = _wgtCanvas.scrollTop;
        _wgtDrag = { wrap: wrap, srcId: srcId,
                     ox: e.clientX - wrap.offsetLeft + csl,
                     oy: e.clientY - wrap.offsetTop  + cst };
        wrap.style.zIndex = ++_wgtZ; e.preventDefault();
        document.body.classList.add('wgt-dragging');
    });
    // Resize — bottom-right corner handle
    rzh.addEventListener('mousedown', function(e) {
        _wgtRz = { wrap: wrap, srcId: srcId, sx: e.clientX, sy: e.clientY, sw: wrap.offsetWidth, sh: wrap.offsetHeight };
        e.preventDefault(); e.stopPropagation();
    });

    _wgtRenderSettingsPanel();
}

// ── Single global drag/resize controller (installed once) ──
var _wgtDrag = null;   // { wrap, srcId, ox, oy } while dragging
var _wgtRz   = null;   // { wrap, srcId, sx, sy, sw, sh } while resizing
// Auto-scroll the canvas when dragging a panel near the viewport edge
var _wgtAutoScrollFrame = null;
function _wgtAutoScroll(cx, cy) {
    var EDGE = 48, SPEED = 10;
    var dx = 0, dy = 0;
    if (cx > window.innerWidth  - EDGE) dx =  SPEED;
    if (cx < EDGE)                      dx = -SPEED;
    if (cy > window.innerHeight - EDGE) dy =  SPEED;
    if (cy < EDGE)                      dy = -SPEED;
    if (dx || dy) {
        _wgtCanvas.scrollLeft = Math.max(0, _wgtCanvas.scrollLeft + dx);
        _wgtCanvas.scrollTop  = Math.max(0, _wgtCanvas.scrollTop  + dy);
    }
}

document.addEventListener('mousemove', function(e) {
    if (_wgtDrag) {
        var wrap = _wgtDrag.wrap;
        // Position in canvas-space: clientXY + canvas scroll offset
        var nx = Math.max(0, e.clientX - _wgtDrag.ox + _wgtCanvas.scrollLeft);
        var ny = Math.max(0, e.clientY - _wgtDrag.oy + _wgtCanvas.scrollTop);
        // Viewport-bound mode: clamp right/bottom so panels can't go off-screen.
        // Left/top are already clamped via Math.max(0,…) above.
        if (!_wgtInfiniteCanvas()) {
            nx = Math.min(nx, Math.max(0, window.innerWidth  - wrap.offsetWidth));
            ny = Math.min(ny, Math.max(0, window.innerHeight - wrap.offsetHeight));
        }
        wrap.style.left = nx + 'px'; wrap.style.top = ny + 'px';
        _wgtHighlightZoneUnder(e.clientX, e.clientY, wrap);
        if (_wgtInfiniteCanvas()) _wgtAutoScroll(e.clientX, e.clientY);
    } else if (_wgtRz) {
        var w = _wgtRz.wrap;
        // Clamp to viewport so the panel can't be resized off-screen — the resize handle
        // is at the bottom-right corner; once it goes off-screen the user loses access to it.
        var maxW = Math.floor(window.innerWidth  - w.offsetLeft - 4);
        var maxH = Math.floor(window.innerHeight - w.offsetTop  - 4);
        w.style.width  = Math.max(160, Math.min(maxW, _wgtRz.sw + (e.clientX - _wgtRz.sx))) + 'px';
        w.style.height = Math.max(80,  Math.min(maxH, _wgtRz.sh + (e.clientY - _wgtRz.sy))) + 'px';
    }
});
document.addEventListener('mouseup', function(e) {
    if (_wgtDrag) {
        var d = _wgtDrag; _wgtDrag = null;
        // _wgtDragTarget was set on the last mousemove — use it to get both the zone and the
        // precise insert position (before which sibling panel to land).
        var dropTarget = _wgtDragTarget;
        var zoneKey = dropTarget ? dropTarget.zoneKey : _wgtZoneUnderPoint(e.clientX, e.clientY, d.wrap);
        var insertBefore = (dropTarget && dropTarget.zoneKey === zoneKey) ? dropTarget.insertBefore : null;
        document.body.classList.remove('wgt-dragging');
        _wgtDragTarget = null;
        _wgtClearZoneHighlights();
        if (zoneKey) { _widgetDockToZone(d.srcId, zoneKey, insertBefore); }
        else { _wgtSaveState(d.srcId, { floating: true, x: d.wrap.offsetLeft, y: d.wrap.offsetTop, w: d.wrap.offsetWidth, h: d.wrap.offsetHeight }); }
    }
    if (_wgtRz) {
        var r = _wgtRz; _wgtRz = null;
        _wgtSaveState(r.srcId, { floating: true, w: r.wrap.offsetWidth, h: r.wrap.offsetHeight });
    }
});

// Zone detection helpers
function _wgtShowSnapHints(show) {
    // No-op — zones are always present in the DOM; body.wgt-dragging class does the work
}
// Read the element under the cursor, seeing THROUGH the dragged panel AND the float canvas.
// Both must be temporarily transparent so elementFromPoint reaches the dock zones below.
function _wgtElUnder(cx, cy, skipEl) {
    var oldWrap   = skipEl.style.pointerEvents;
    var oldCanvas = _wgtCanvas ? _wgtCanvas.style.pointerEvents : null;
    skipEl.style.pointerEvents = 'none';
    if (_wgtCanvas) _wgtCanvas.style.pointerEvents = 'none';
    var under = document.elementFromPoint(cx, cy);
    skipEl.style.pointerEvents = oldWrap;
    if (_wgtCanvas) _wgtCanvas.style.pointerEvents = oldCanvas !== null ? oldCanvas : '';
    return under;
}

// _wgtDragTarget — last hovered zone + insert position (set during mousemove)
var _wgtDragTarget = null; // { zone: DOMElement, zoneKey: string, insertBefore: DOMElement|null }

// Remove the blue insertion-position indicator line from whatever zone it's in
function _wgtRemoveInsertIndicator() {
    var ind = document.getElementById('wgt-insert-ind');
    if (ind && ind.parentNode) ind.parentNode.removeChild(ind);
}

function _wgtHighlightZoneUnder(cx, cy, skipEl) {
    _wgtClearZoneHighlights();
    _wgtDragTarget = null;
    var under = _wgtElUnder(cx, cy, skipEl);
    var zone = under && under.closest ? under.closest('.wgt-dock-zone') : null;
    if (!zone) return;
    zone.classList.add('wgt-zone-hover');

    // Resolve zone key
    var zoneKey = null;
    Object.keys(_WGT_ZONE_IDS).forEach(function(k) { if (_WGT_ZONE_IDS[k] === zone.id) zoneKey = k; });

    // Find which position within the zone the cursor is at (by comparing cursor Y to each
    // panel's vertical midpoint). insertBefore=null means append to end.
    var panelsInZone = Array.from(zone.children).filter(function(c) {
        return c.id && !c.classList.contains('wgt-zone-rzh') && c.id !== (skipEl && skipEl.id);
    });
    var insertBefore = null;
    for (var i = 0; i < panelsInZone.length; i++) {
        var r = panelsInZone[i].getBoundingClientRect();
        if (cy < r.top + r.height / 2) { insertBefore = panelsInZone[i]; break; }
    }
    _wgtDragTarget = { zone: zone, zoneKey: zoneKey, insertBefore: insertBefore };

    // Show a thin blue line indicating where the panel will land
    var ind = document.getElementById('wgt-insert-ind') || document.createElement('div');
    ind.id = 'wgt-insert-ind';
    ind.style.cssText = 'height:2px;background:var(--accent,#5b8dee);margin:0 2px;pointer-events:none;border-radius:1px;flex-shrink:0;';
    if (insertBefore && zone.contains(insertBefore)) {
        zone.insertBefore(ind, insertBefore);
    } else {
        var rzh = zone.querySelector('.wgt-zone-rzh');
        if (rzh) zone.insertBefore(ind, rzh); else zone.appendChild(ind);
    }
}
function _wgtClearZoneHighlights() {
    document.querySelectorAll('.wgt-dock-zone.wgt-zone-hover').forEach(function(el) {
        el.classList.remove('wgt-zone-hover');
    });
    _wgtRemoveInsertIndicator();
}
function _wgtZoneUnderPoint(cx, cy, skipEl) {
    // Re-use the drag target set during the last mousemove — same cursor position, avoids
    // a second elementFromPoint call and keeps the insert position consistent.
    if (_wgtDragTarget) return _wgtDragTarget.zoneKey;
    var under = _wgtElUnder(cx, cy, skipEl);
    var zone = under && under.closest ? under.closest('.wgt-dock-zone') : null;
    if (!zone) return null;
    var zoneId = zone.id, found = null;
    Object.keys(_WGT_ZONE_IDS).forEach(function(k) { if (_WGT_ZONE_IDS[k] === zoneId) found = k; });
    return found;
}

// Reset a floating panel to its natural (CSS-determined) size and re-clamp it fully on-screen.
// Triggered by the ↺ button in the float header.
function _widgetResetSize(srcId) {
    var wrap = document.getElementById('wft_' + srcId);
    if (!wrap) return;
    // Clear inline size — panel reverts to CSS-determined natural size
    wrap.style.width  = '';
    wrap.style.height = '';
    // Scroll canvas back to origin so the panel comes into view
    _wgtCanvas.scrollLeft = 0;
    _wgtCanvas.scrollTop  = 0;
    // After one frame the browser has reflowed and we can read the natural dimensions
    requestAnimationFrame(function() {
        var pw = wrap.offsetWidth, ph = wrap.offsetHeight;
        // Clamp to fully within the visible viewport (canvas at scroll 0 = viewport)
        var nx = Math.max(0, Math.min(window.innerWidth  - pw, wrap.offsetLeft));
        var ny = Math.max(0, Math.min(window.innerHeight - ph, wrap.offsetTop));
        wrap.style.left = nx + 'px';
        wrap.style.top  = ny + 'px';
        var all = _wgtGetLayout();
        var st  = all[srcId] || {};
        delete st.w; delete st.h;
        st.x = nx; st.y = ny;
        all[srcId] = st;
        localStorage.setItem('es_widgetLayout', JSON.stringify(all));
    });
}
window._widgetResetSize = _widgetResetSize;

// Dock to home (return to original placeholder)
function _widgetDock(srcId) {
    _widgetDockToZone(srcId, 'home');
}

// Hide the panel. Captures current location first so settings can offer a one-click restore.
function _widgetClose(srcId) {
    // Snapshot location BEFORE docking home so we can offer "↩ Restore" in settings (Finding 3)
    var prevSt   = _wgtGetLayout()[srcId] || {};
    var prevZone = prevSt.floating ? 'float' : (prevSt.zone && prevSt.zone !== 'home' ? prevSt.zone : null);
    _widgetDock(srcId);  // returns to home placeholder, sets state to home/visible
    var src = document.getElementById(srcId);
    if (src) src.style.display = 'none';
    _wgtSaveState(srcId, { floating: false, hidden: true,
                           prevZone: prevZone,          // last zone or 'float'
                           x: prevSt.x, y: prevSt.y,   // float position preserved for re-float
                           w: prevSt.w, h: prevSt.h });
    _wgtSyncAllGrids();
    _wgtRefreshZoneClasses();
    _wgtRenderSettingsPanel();
}

// One-time hint shown to first-run users when the Room Scene panel is auto-hidden (P6).
function _wgtShowRoomSceneHint() {
    var anchor = document.getElementById('votingSection');
    if (!anchor || !anchor.parentNode) return;
    var chip = document.createElement('div');
    chip.id = 'roomSceneHintChip';
    chip.className = 'alert alert-info d-flex align-items-center justify-content-between gap-2 py-2 px-3 mb-2';
    chip.style.fontSize = '0.8rem';
    chip.innerHTML =
        '<span>🏠 Room Scene is available — enable it in ⚙ Settings → panels</span>' +
        '<span class="d-flex gap-2 align-items-center">' +
            '<button type="button" class="btn btn-sm btn-primary py-0 px-2" data-action-click="show-room-scene-hint">Show now</button>' +
            '<button type="button" class="btn-close" aria-label="Dismiss" data-action-click="dismiss-room-scene-hint"></button>' +
        '</span>';
    anchor.parentNode.insertBefore(chip, anchor);
}

// Restore a hidden panel (show, at home position)
function _widgetShow(srcId) {
    var src = document.getElementById(srcId);
    if (src) { src.style.display = ''; src.style.opacity = ''; }
    _wgtSaveState(srcId, { hidden: false });
    _wgtSyncAllGrids();
    _wgtRefreshZoneClasses();
    _wgtRenderSettingsPanel();
    // P7: the Room Scene's 3D module graph is lazy-loaded — kick off init now that the
    // panel is no longer display:none (it was a no-op CSS placeholder while hidden).
    if (srcId === 'roomScenePanel' && window.RoomScene) RoomScene.ensureStarted();
}

// ── Within-zone ordering ──────────────────────────────────────────────────────────────
// Saves the current DOM order of all panels inside a dock zone to localStorage.
// Called whenever a panel is docked or reordered.
function _wgtSaveZoneOrder(zoneEl) {
    if (!zoneEl || !zoneEl.id) return;
    var zoneKey = null;
    Object.keys(_WGT_ZONE_IDS).forEach(function(k) { if (_WGT_ZONE_IDS[k] === zoneEl.id) zoneKey = k; });
    if (!zoneKey) return;
    var order = Array.from(zoneEl.children)
        .filter(function(c) { return c.id && !c.classList.contains('wgt-zone-rzh'); })
        .map(function(c) { return c.id; });
    var saved = JSON.parse(localStorage.getItem('es_wgtZoneOrder') || '{}');
    if (order.length > 1) saved[zoneKey] = order;
    else delete saved[zoneKey];
    localStorage.setItem('es_wgtZoneOrder', JSON.stringify(saved));
}
window._wgtSaveZoneOrder = _wgtSaveZoneOrder;

// Re-orders panels within each zone according to the saved order.
// Called at end of _wgtRestore so persisted order survives page reload.
function _wgtApplyZoneOrders() {
    var saved = JSON.parse(localStorage.getItem('es_wgtZoneOrder') || '{}');
    Object.keys(saved).forEach(function(zk) {
        var zoneEl = _WGT_ZONE_IDS[zk] && document.getElementById(_WGT_ZONE_IDS[zk]);
        if (!zoneEl) return;
        var rzh = zoneEl.querySelector('.wgt-zone-rzh');
        saved[zk].forEach(function(id) {
            var el = document.getElementById(id);
            if (el && zoneEl.contains(el)) {
                if (rzh) zoneEl.insertBefore(el, rzh); else zoneEl.appendChild(el);
            }
        });
    });
}
window._wgtApplyZoneOrders = _wgtApplyZoneOrders;

// Move a panel one step up (-1) or down (+1) within its dock zone.
// Called from the ▲/▼ buttons in Settings.
function _wgtReorderInZone(id, dir) {
    var src = document.getElementById(id);
    if (!src) return;
    var zoneEl = src.parentNode;
    if (!zoneEl || !zoneEl.classList.contains('wgt-dock-zone')) return;
    var panels = Array.from(zoneEl.children).filter(function(c) {
        return !c.classList.contains('wgt-zone-rzh');
    });
    var idx = panels.indexOf(src);
    if (dir < 0 && idx > 0) {
        // Move up: insert before the previous sibling
        zoneEl.insertBefore(src, panels[idx - 1]);
    } else if (dir > 0 && idx < panels.length - 1) {
        // Move down: insert after the next sibling (before panels[idx+2] or rzh/end)
        var rzh = zoneEl.querySelector('.wgt-zone-rzh');
        var anchor = panels[idx + 2] || rzh || null;
        if (anchor) zoneEl.insertBefore(src, anchor); else zoneEl.appendChild(src);
    } else {
        return; // already at boundary — nothing to do
    }
    _wgtSaveZoneOrder(zoneEl);
    _wgtRenderSettingsPanel();
}
window._wgtReorderInZone = _wgtReorderInZone;

// Reset all panels to home + visible + clear zone sizes
function _wgtResetAll() {
    // Clear persisted state first so _wgtSyncGrid computes "home" for every panel
    localStorage.removeItem('es_widgetLayout');
    localStorage.removeItem('es_wgtZoneSizes');
    localStorage.removeItem('es_wgtZoneOrder');
    _wgtRegistry.forEach(function(w) {
        // If the panel was orphaned (lost from DOM by a prior bug), re-attach it via the
        // stored _el reference before calling dock-home, which needs getElementById to work.
        if (w._el && !document.contains(w._el)) {
            var anchor = document.getElementById('wgh_' + w.id);
            if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(w._el, anchor.nextSibling);
            else { var mc = document.querySelector('.main-content'); if (mc) mc.appendChild(w._el); }
        }
        _widgetDockToZone(w.id, 'home');
    });
    // Reset zone sizes
    Object.keys(_WGT_ZONE_IDS).forEach(function(k) {
        var el = document.getElementById(_WGT_ZONE_IDS[k]);
        if (el) el.style.minHeight = '';
    });
    _wgtRefreshZoneClasses();
    _wgtRenderSettingsPanel();
}
window._wgtResetAll = _wgtResetAll;

// ── Infinite-canvas setting ────────────────────────────────────────────────────────────
// 'es_wgtInfiniteCanvas' === '1' → panels can scroll off-screen (canvas grows, scrollbars appear).
// '0' (default) → viewport-bound mode: drag clamps to keep panels fully on-screen.
function _wgtInfiniteCanvas() { return localStorage.getItem('es_wgtInfiniteCanvas') === '1'; }
function _wgtSetInfiniteCanvas(on) {
    localStorage.setItem('es_wgtInfiniteCanvas', on ? '1' : '0');
    _wgtApplyCanvasSetting();
    var el = document.getElementById('wgt-infinite-canvas-toggle');
    if (el) el.checked = !!on;
}
function _wgtApplyCanvasSetting() {
    document.body.classList.toggle('wgt-infinite-canvas', _wgtInfiniteCanvas());
}
window._wgtSetInfiniteCanvas  = _wgtSetInfiniteCanvas;
window._wgtApplyCanvasSetting = _wgtApplyCanvasSetting;

// Inject a ⊡ detach button into an element's header
function _wgtAddDetachBtn(srcId, title) {
    var src = document.getElementById(srcId);
    // Guard: use data-for attribute so we only skip when THIS widget's own button already
    // exists — not when a nested child widget happens to have a .wgt-detach-btn inside it
    // (e.g. session-tc-bar is nested inside currentStoryBar).
    if (!src || src.querySelector('.wgt-detach-btn[data-for="' + srcId + '"]')) return;
    var btn = document.createElement('button');
    btn.className = 'wgt-detach-btn'; btn.title = 'Float this panel';
    btn.textContent = '⊡';
    btn.setAttribute('data-for', srcId);
    btn.onclick = function(e) { e.stopPropagation(); _widgetDetach(srcId, title); };
    // Target the panel's real visible header — skip resize handles and dock zones which
    // come first in the DOM but are not user-visible header elements.
    var hdr = src.querySelector(':scope > .panel-header')
           || src.querySelector(':scope > .controls-collapse-header')
           || src.querySelector(':scope > h6')
           || src.querySelector(':scope > div:not(#sidebar-resize-handle):not(#controls-resize-handle):not(.wgt-dock-zone)');
    if (hdr) {
        if (hdr.classList.contains('panel-header')) {
            // panel-header uses justify-content-between — inject ⊡ INTO the inner h6 so it
            // sits LEFT of the title text rather than being space-between'd to the far left
            // while the title floats to the far right.
            var h6El = hdr.querySelector('h6');
            if (h6El) h6El.insertBefore(btn, h6El.firstChild);
            else      hdr.insertBefore(btn, hdr.firstChild);
        } else {
            // Compact bars (current-story-bar, chat) prepend the button on the left.
            var isCompactBar = hdr.classList.contains('d-flex') || hdr.classList.contains('chat-header');
            if (isCompactBar) hdr.insertBefore(btn, hdr.firstChild);
            else              hdr.appendChild(btn);
        }
    } else {
        src.insertBefore(btn, src.firstChild);
    }
}

// Reset a single panel to its default home state — clears saved layout entry, un-hides,
// removes float wrapper and zone placement, returns to original home anchor position.
function _wgtResetPanel(id) {
    var all = _wgtGetLayout();
    delete all[id];
    localStorage.setItem('es_widgetLayout', JSON.stringify(all));
    _widgetDockToZone(id, 'home');
    var src = document.getElementById(id);
    if (src) { src.style.display = ''; src.style.opacity = ''; }
    _wgtSyncGrid(id);
    _wgtRefreshZoneClasses();
    _wgtRenderSettingsPanel();
}
window._wgtResetPanel = _wgtResetPanel;

// Clamp every floating panel back inside the visible viewport and scroll canvas to origin.
// Useful when panels have drifted off-screen after a resize or layout change.
function _wgtBringIntoView() {
    _wgtCanvas.scrollLeft = 0;
    _wgtCanvas.scrollTop  = 0;
    _wgtRegistry.forEach(function(w) {
        var wrap = document.getElementById('wft_' + w.id);
        if (!wrap) return;
        var mw = Math.max(80,  wrap.offsetWidth);
        var mh = Math.max(40,  wrap.offsetHeight);
        var nx = Math.max(0, Math.min(window.innerWidth  - mw, wrap.offsetLeft));
        var ny = Math.max(0, Math.min(window.innerHeight - mh, wrap.offsetTop));
        wrap.style.left = nx + 'px'; wrap.style.top = ny + 'px';
        _wgtSaveState(w.id, { x: nx, y: ny });
    });
}
window._wgtBringIntoView = _wgtBringIntoView;

// ── Layout presets ──────────────────────────────────────────────────────────────────────
// Each preset is a snapshot: panel locations (zone/hidden), collapse states.
// Applying a preset calls _wgtResetAll first so every panel returns to a clean home state,
// then each entry is applied in sequence.
var _WGT_PRESETS = {
    'default': {
        label: '🏠 Default', desc: 'Everything visible at home positions',
        panels: {} // empty → reset-all is sufficient
    },
    'focus-voting': {
        label: '🃏 Focus Voting', desc: 'Minimal UI for voting — hide controls/vibe/chat, collapse stories',
        panels: {
            'roomControlsPanel':   { hidden: true },
            'vibeCheckPanel':      { hidden: true },
            'session-tc-bar':      { hidden: true },
            'chatPanel':           { hidden: true }
        },
        storiesCollapsed: true, controlsCollapsed: false
    },
    'facilitator': {
        // Distinct from Default: the facilitator typically doesn't vote themselves.
        // Voting cards are hidden; participants are promoted to C-top so vote status is prominent;
        // stories and controls are expanded so the facilitator can manage the session.
        label: '🎮 Facilitator', desc: 'Participants prominent, voting hidden, stories + controls expanded',
        panels: {
            'votingSection':       { hidden: true },
            'vibeCheckPanel':      { hidden: true },
            'participantsSection': { zone: 'C-top' }
        },
        storiesCollapsed: false, controlsCollapsed: false
    },
    'chat-focus': {
        label: '💬 Chat Focus', desc: 'Chat pinned in bottom strip, stories + controls collapsed',
        panels: {
            'chatPanel':           { zone: 'Bot' },
            'vibeCheckPanel':      { hidden: true },
            'session-tc-bar':      { hidden: true }
        },
        storiesCollapsed: true, controlsCollapsed: true
    }
};

function _wgtApplyPreset(key) {
    var preset = _WGT_PRESETS[key];
    if (!preset) return;
    _wgtResetAll(); // bring every panel home first
    // Give the DOM one tick to settle after reset
    requestAnimationFrame(function() {
        Object.keys(preset.panels || {}).forEach(function(id) {
            var cfg = preset.panels[id];
            if (cfg.hidden) {
                _widgetClose(id);
            } else if (cfg.zone) {
                _widgetDockToZone(id, cfg.zone);
            }
        });
        if (preset.storiesCollapsed  !== undefined) _setStoriesCollapsed(preset.storiesCollapsed);
        if (preset.controlsCollapsed !== undefined) _setControlsCollapsed(preset.controlsCollapsed);
        _wgtRenderSettingsPanel();
    });
}
window._wgtApplyPreset = _wgtApplyPreset;

// ── Layout lock ─────────────────────────────────────────────────────────────────────────
// When locked, dragging, floating, and resize handles are disabled.  A body class drives
// CSS pointer-event suppression; JS guards in _widgetDetach and the drag mousedown check it.
function _wgtLocked() { return localStorage.getItem('es_wgtLocked') === '1'; }
function _wgtSetLocked(on) {
    localStorage.setItem('es_wgtLocked', on ? '1' : '0');
    document.body.classList.toggle('wgt-locked', !!on);
    var el = document.getElementById('wgt-lock-toggle');
    if (el) el.checked = !!on;
}
window._wgtSetLocked = _wgtSetLocked;
// Apply lock state on load
(function() {
    if (_wgtLocked()) document.body.classList.add('wgt-locked');
})();

// Dock a panel from the settings UI — handles all three cases: zone, float, hide.
function _wgtDockFromSettings(id, val) {
    if (val === 'float') {
        var reg = _wgtRegistry.find(function(w) { return w.id === id; });
        _widgetDetach(id, reg ? reg.title : id);
    } else if (val === 'hidden') {
        _widgetClose(id);
    } else {
        _widgetDockToZone(id, val);
    }
}
window._wgtDockFromSettings = _wgtDockFromSettings;

// Highlight a panel row in the settings list (called from layout preview chip clicks).
function _wgtHighlightPanel(id) {
    var row = document.getElementById('wgt-row-' + id);
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    row.style.transition = 'background 0.15s';
    row.style.background = 'rgba(91,141,238,0.18)';
    setTimeout(function() { row.style.background = ''; }, 900);
}
window._wgtHighlightPanel = _wgtHighlightPanel;

// Render the panel state list in Settings → Other
function _wgtRenderSettingsPanel() {
    var el = document.getElementById('wgt-settings-list');
    if (!el || !_wgtRegistry.length) return;
    var all = _wgtGetLayout();

    // ── Zone options for the dropdown ──────────────────────────────────────
    var ZONE_OPTS = [
        { v: 'home',   l: '🏠 Home (default position)' },
        { v: 'L-top',  l: '◁▲ Left · top' },
        { v: 'L-bot',  l: '◁▼ Left · bottom' },
        { v: 'C-top',  l: '▲ Centre · top' },
        { v: 'C-bot',  l: '▼ Centre · bottom' },
        { v: 'R-top',  l: '▷▲ Right · top' },
        { v: 'R-bot',  l: '▷▼ Right · bottom' },
        { v: 'Bot',    l: '▼▬ Bottom strip' },
        { v: 'float',  l: '⊡ Floating window' },
        { v: 'hidden', l: '× Hidden' }
    ];

    // ── Build layout preview ───────────────────────────────────────────────
    // Build zoneMap in DOM order (= visual order = priority order).
    // This ensures the preview always reflects the actual on-screen stacking.
    var zoneMap = {};
    ['L-top','L-bot','C-top','C-bot','R-top','R-bot','Bot'].forEach(function(zk) {
        var zoneEl = _WGT_ZONE_IDS[zk] && document.getElementById(_WGT_ZONE_IDS[zk]);
        if (!zoneEl) { zoneMap[zk] = []; return; }
        zoneMap[zk] = Array.from(zoneEl.children)
            .filter(function(c) { return c.id && !c.classList.contains('wgt-zone-rzh'); })
            .map(function(c) { return _wgtRegistry.find(function(w) { return w.id === c.id; }); })
            .filter(Boolean);
    });

    // Panels not accounted for by zones are either at home, floating, or hidden
    var zonedIds = Object.keys(zoneMap).reduce(function(s, k) {
        zoneMap[k].forEach(function(w) { s[w.id] = true; }); return s;
    }, {});
    var homeLeft = null, homeRight = null, homeMain = [], floating = [], hidden = [];
    _wgtRegistry.forEach(function(w) {
        if (zonedIds[w.id]) return;
        var st = all[w.id] || {};
        if (st.hidden)   { hidden.push(w);   return; }
        if (st.floating) { floating.push(w); return; }
        if (w.id === 'storiesPanel')           homeLeft  = w;
        else if (w.id === 'roomControlsPanel') homeRight = w;
        else                                   homeMain.push(w);
    });

    function pvChip(w, extraCls, orderNum, totalInZone) {
        var lbl = w.title.split(' ').slice(0, 2).join(' ');
        // Show numeric order badge when multiple panels share a zone
        var badge = (totalInZone > 1 && orderNum >= 0)
            ? '<span style="font-size:0.55rem;opacity:0.55;margin-right:1px;">' + (orderNum + 1) + '.</span>'
            : '';
        return '<span class="wgt-pv-chip ' + (extraCls||'') + '" title="' + w.title
             + (totalInZone > 1 ? ' — position ' + (orderNum+1) + ' of ' + totalInZone : '')
             + '" data-action-click="highlight-panel" data-panel="' + w.id + '">' + badge + lbl + '</span>';
    }
    function pvCell(content, extraCls, style) {
        return '<div class="wgt-pv-cell ' + (extraCls||'') + '"' + (style ? ' style="' + style + '"' : '') + '>'
             + content + '</div>';
    }
    function pvZone(zk, label, extraCls) {
        var panels = zoneMap[zk] || [];
        var total = panels.length;
        var cls = 'wgt-pv-zone' + (total ? ' wgt-pv-occupied' : '') + (extraCls ? ' ' + extraCls : '');
        var chipsHtml = panels.map(function(p, i) { return pvChip(p, '', i, total); }).join('');
        return pvCell(
            '<span class="wgt-pv-zl">' + label + '</span>'
            + (total ? '<div class="wgt-pv-chips">' + chipsHtml + '</div>' : ''),
            cls
        );
    }
    function pvHome(w) {
        return w ? pvChip(w, '', -1, 1) : '<span class="wgt-pv-empty">—</span>';
    }

    var previewHtml = '<div class="wgt-pv">'
        + '<div class="wgt-pv-grid">'
        // Row 1: top zones
        + pvZone('L-top', '◁▲ L-top')
        + pvZone('C-top', '▲ C-top')
        + pvZone('R-top', '▷▲ R-top')
        // Row 2: home columns + main content
        + pvCell('<span class="wgt-pv-zl">Left col</span>' + pvHome(homeLeft), 'wgt-pv-col-home')
        + pvCell('<span class="wgt-pv-zl">Main content</span><div class="wgt-pv-chips">'
                 + (homeMain.length ? homeMain.map(pvChip).join('') : '<span class="wgt-pv-empty">—</span>')
                 + '</div>', 'wgt-pv-main')
        + pvCell('<span class="wgt-pv-zl">Right col</span>' + pvHome(homeRight), 'wgt-pv-col-home')
        // Row 3: bottom zones
        + pvZone('L-bot', '◁▼ L-bot')
        + pvZone('C-bot', '▼ C-bot')
        + pvZone('R-bot', '▷▼ R-bot')
        // Row 4: Bot zone full-width
        + pvZone('Bot', '▼▬ Bottom strip', 'wgt-pv-span')
        + '</div>';

    // Floating + hidden summary rows
    if (floating.length) {
        previewHtml += '<div class="wgt-pv-float-row"><span class="wgt-pv-zl">⊡ Floating:</span>'
            + floating.map(function(w) { return pvChip(w, 'wgt-pv-float-chip'); }).join('') + '</div>';
    }
    if (hidden.length) {
        previewHtml += '<div class="wgt-pv-hidden-row"><span class="wgt-pv-zl">× Hidden:</span>'
            + hidden.map(function(w) { return pvChip(w, 'wgt-pv-hidden-chip'); }).join('') + '</div>';
    }
    previewHtml += '</div>';

    // ── Panel list with zone dropdown + reorder buttons ───────────────────
    var isMob = window.innerWidth < 768;
    var listHtml = _wgtRegistry.map(function(w) {
        var st = all[w.id] || {};
        var isHidden = !!st.hidden;
        var isFloat  = !isHidden && !!st.floating;
        var curVal   = isFloat ? 'float' : (isHidden ? 'hidden' : (st.zone || 'home'));

        // For hidden panels that have a saved previous location, prepend a one-click restore
        // option so the user doesn't have to hunt for the zone they were in (Finding 3).
        var restoreOpt = '';
        if (isHidden && st.prevZone) {
            var prevOpt = ZONE_OPTS.find(function(o) { return o.v === st.prevZone; });
            var prevLbl = prevOpt ? prevOpt.l : st.prevZone;
            restoreOpt = '<option value="' + st.prevZone + '">↩ Restore to ' + prevLbl + '</option>'
                       + '<option disabled>──────────</option>';
        }
        var opts = restoreOpt + ZONE_OPTS.map(function(o) {
            var dis = (o.v === 'float' && isMob) ? ' disabled' : '';
            return '<option value="' + o.v + '"' + (curVal === o.v ? ' selected' : '') + dis + '>'
                 + o.l + '</option>';
        }).join('');

        // ▲▼ reorder controls — only shown when the panel is in a zone with >1 panel
        var reorderHtml = '';
        if (!isHidden && !isFloat && curVal !== 'home') {
            var zEl = _WGT_ZONE_IDS[curVal] && document.getElementById(_WGT_ZONE_IDS[curVal]);
            if (zEl) {
                var sibs = Array.from(zEl.children).filter(function(c) {
                    return c.id && !c.classList.contains('wgt-zone-rzh');
                });
                var idx = sibs.findIndex(function(c) { return c.id === w.id; });
                if (sibs.length > 1 && idx >= 0) {
                    var btnStyle = 'font-size:0.68rem;line-height:1;padding:1px 5px;';
                    reorderHtml = '<button class="btn btn-sm btn-outline-secondary" style="' + btnStyle + '"'
                        + (idx === 0 ? ' disabled' : '')
                        + ' data-action-click="reorder-panel" data-panel="' + w.id + '" data-step="-1" title="Move up in zone">▲</button>'
                        + '<button class="btn btn-sm btn-outline-secondary" style="' + btnStyle + '"'
                        + (idx === sibs.length - 1 ? ' disabled' : '')
                        + ' data-action-click="reorder-panel" data-panel="' + w.id + '" data-step="1" title="Move down in zone">▼</button>';
                }
            }
        }

        // ── Collapse toggle + column width for sidebar panels ─────────
        var colCtrlHtml = '';
        if (w.id === 'storiesPanel' || w.id === 'roomControlsPanel') {
            var isStories  = w.id === 'storiesPanel';
            var cpEl = document.getElementById(isStories ? 'storiesPanel' : 'roomControlsPanel');
            var isCollapsed = cpEl && cpEl.classList.contains('collapsed');
            var collapseBtn = '<button class="btn btn-sm py-0 px-2 ' + (isCollapsed ? 'btn-warning' : 'btn-outline-secondary')
                + '" style="font-size:0.68rem;" data-action-click="collapse-panel" data-panel="' + w.id + '" title="Toggle panel collapse">'
                + (isCollapsed ? (isStories ? '⟩ Collapsed' : '⟨ Collapsed') : (isStories ? '⟨ Expanded' : '⟩ Expanded'))
                + '</button>';
            // Column width slider: sidebar 80–500px, controls 140–400px
            var lsKey  = isStories ? 'es_sidebarWidth' : 'es_controlsWidth';
            var minW = isStories ? 80 : 140, maxW = isStories ? 500 : 400;
            // Read saved (expanded) width from localStorage so slider shows useful value even when collapsed
            var curW = parseInt(localStorage.getItem(lsKey)) || (isStories ? 260 : 220);
            colCtrlHtml = collapseBtn
                + '<label class="ms-2 me-1" style="font-size:0.68rem;white-space:nowrap;">Width:</label>'
                + '<input type="range" min="' + minW + '" max="' + maxW + '" value="' + curW + '" '
                + 'style="width:70px;" title="Column width (' + curW + 'px)" '
                + 'data-action-input="resize-panel-column" data-panel="' + w.id + '">'
                + '<span style="font-size:0.65rem;min-width:28px;">' + curW + 'px</span>';
        }

        // ↺ reset always comes immediately after the dropdown so its column position never
        // shifts — the ▲▼ reorder buttons follow and are only present for multi-panel zones.
        var resetBtn = '<button class="btn btn-sm btn-outline-secondary py-0 px-1" style="font-size:0.68rem;" '
            + 'data-action-click="reset-panel" data-panel="' + w.id + '" title="Reset this panel to its default home position">↺</button>';

        return '<div id="wgt-row-' + w.id + '" class="d-flex align-items-center gap-1 mb-1 small flex-wrap" '
             + 'style="border-radius:4px;padding:2px 4px;transition:background 0.15s;">'
             + '<span style="min-width:120px;font-size:0.75rem;">' + w.title + '</span>'
             + '<select class="form-select wgt-zone-select" '
             + 'data-action-change="dock-panel-from-settings" data-panel="' + w.id + '">'
             + opts + '</select>'
             + resetBtn
             + reorderHtml
             + colCtrlHtml
             + '</div>';
    }).join('');

    el.innerHTML = previewHtml + listHtml;
}
window._wgtRenderSettingsPanel = _wgtRenderSettingsPanel;

// ── Scrollable float canvas ────────────────────────────────────────────────────────
// Float panels live inside this canvas as position:absolute elements.
// When panels go beyond the viewport the canvas grows scrollbars so users can scroll to them.
// The canvas background forwards pointer events through to the page underneath so clicks
// on voting cards, participants etc. still work normally.
var _wgtCanvas = (function() {
    var cv = document.createElement('div');
    cv.id = 'wgt-float-canvas';
    document.body.appendChild(cv);

    // Forward background mousedown/click events to whatever is behind the canvas.
    // Scrollbar clicks are excluded: offsetX > clientWidth means the vertical scrollbar strip.
    function _fwd(e) {
        if (e.target !== cv) return; // click is on a float panel — let it handle itself
        var inScrollbarV = e.offsetX > cv.clientWidth;
        var inScrollbarH = e.offsetY > cv.clientHeight;
        if (inScrollbarV || inScrollbarH) return; // real scrollbar click — don't intercept
        cv.style.pointerEvents = 'none';
        var under = document.elementFromPoint(e.clientX, e.clientY);
        cv.style.pointerEvents = '';
        if (under && under !== cv) {
            under.dispatchEvent(new MouseEvent(e.type, {
                bubbles: true, cancelable: true, view: window, detail: e.detail,
                clientX: e.clientX, clientY: e.clientY,
                screenX: e.screenX, screenY: e.screenY,
                button: e.button, buttons: e.buttons,
                ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey
            }));
        }
    }
    cv.addEventListener('mousedown', _fwd);
    cv.addEventListener('click',     _fwd);

    // Forward wheel events to the element underneath ONLY when the canvas itself has
    // no scrollable overflow (i.e. no floats are off-screen). When floats ARE off-screen,
    // native canvas scroll handles it so stories/main-content lists can still be scrolled.
    cv.addEventListener('wheel', function(e) {
        if (e.target !== cv) return;
        var canScroll = cv.scrollWidth > cv.clientWidth || cv.scrollHeight > cv.clientHeight;
        if (!canScroll) {
            cv.style.pointerEvents = 'none';
            var under = document.elementFromPoint(e.clientX, e.clientY);
            cv.style.pointerEvents = '';
            if (under && under !== cv) {
                under.dispatchEvent(new WheelEvent('wheel', {
                    deltaX: e.deltaX, deltaY: e.deltaY, deltaZ: e.deltaZ,
                    deltaMode: e.deltaMode, bubbles: true, cancelable: true
                }));
            }
            e.preventDefault();
        }
    }, { passive: false });

    return cv;
})();

// ── Re-clamp floating panel positions when the window is resized ──────────────────
// Float panels use position:fixed — they don't scroll into view. If the viewport shrinks
// after a panel was placed, it can go off-screen with no way to reach it.
// On window resize, scroll the canvas back to origin and re-clamp any panels that
// are now fully outside the viewport (they'd be unreachable even with scrolling).
window.addEventListener('resize', function() {
    if (_wgtCanvas) { _wgtCanvas.scrollLeft = 0; _wgtCanvas.scrollTop = 0; }
    _wgtRegistry.forEach(function(w) {
        var wrap = document.getElementById('wft_' + w.id);
        if (!wrap) return;
        var maxX = Math.max(0, window.innerWidth  - Math.max(80,  wrap.offsetWidth));
        var maxY = Math.max(0, window.innerHeight - Math.max(40,  wrap.offsetHeight));
        var nx = Math.max(0, Math.min(maxX, wrap.offsetLeft));
        var ny = Math.max(0, Math.min(maxY, wrap.offsetTop));
        if (nx !== wrap.offsetLeft) { wrap.style.left = nx + 'px'; _wgtSaveState(w.id, { x: nx }); }
        if (ny !== wrap.offsetTop)  { wrap.style.top  = ny + 'px'; _wgtSaveState(w.id, { y: ny }); }
    });
});

// Restore persisted state on load + register all widgets
(function _wgtRestore() {
    var widgets = [
        { id: 'vibeCheckPanel',      title: '🌡️ Vibe Check'      },
        { id: 'session-tc-bar',      title: '⏱️ Timer & Clock'   },
        { id: 'votingSection',       title: '🃏 Your Vote'        },
        { id: 'participantsSection', title: '👥 Participants'     },
        { id: 'roomScenePanel',      title: '🏠 Room Scene'       },
        { id: 'storiesPanel',        title: '📋 Stories'          },
        { id: 'roomControlsPanel',   title: '🎮 Controls'         },
        { id: 'currentStoryBar',     title: '📌 Current Story'    },
        { id: 'chatPanel',           title: '💬 Chat'             }
    ];
    _wgtRegistry.push.apply(_wgtRegistry, widgets);

    // AE10: tag the duplicate "🎮 Controls" title (the AK1 collapse header already shows it)
    var ctrlPanel = document.getElementById('roomControlsPanel');
    if (ctrlPanel) {
        var dupTitle = ctrlPanel.querySelector('.control-group .control-title');
        if (dupTitle && /controls/i.test(dupTitle.textContent)) dupTitle.classList.add('wgt-hide-dup-title');
    }

    // Init resize handles on all dock zones + apply persisted sizes
    Object.keys(_WGT_ZONE_IDS).forEach(function(k) {
        var el = document.getElementById(_WGT_ZONE_IDS[k]);
        if (el) _wgtInitZoneResize(k, el);
    });
    _wgtApplyZoneSizes();

    // Create a permanent hidden home-anchor at each panel's ORIGINAL position,
    // so "dock home" always returns the panel exactly where it started.
    // Also store a direct DOM reference so reset can recover an orphaned panel.
    widgets.forEach(function(w) {
        var src = document.getElementById(w.id);
        if (src) {
            w._el = src; // strong ref — survives detachment from DOM
            if (!document.getElementById('wgh_' + w.id)) {
                var a = document.createElement('div');
                a.id = 'wgh_' + w.id; a.className = 'wgt-home-anchor'; a.style.display = 'none';
                src.parentNode.insertBefore(a, src);
            }
        }
        _wgtAddDetachBtn(w.id, w.title);
    });

    var all = _wgtGetLayout();
    // First-run seed: a user who has never opened the Room Scene (no 3D config saved) and
    // has no saved layout entry for it yet gets the panel hidden by default, with a one-time
    // hint chip. Writing the seed here means `all['roomScenePanel']` is defined on every
    // later load, so this block — and the hint — only ever fires once.
    if (all['roomScenePanel'] === undefined && localStorage.getItem('es_roomSceneConfig') === null) {
        _wgtSaveState('roomScenePanel', { hidden: true });
        all = _wgtGetLayout();
        _wgtShowRoomSceneHint();
    }
    // On mobile (<768px) skip all dock-zone and hidden restore — the stacked home layout
    // is the only sensible layout on a small screen.  Desktop state is preserved in storage
    // and resumes when the user next visits on a desktop browser (Finding 1).
    var isMobileViewport = window.innerWidth < 768;
    widgets.forEach(function(w) {
        var state = all[w.id];
        if (!state) return;
        if (isMobileViewport) return; // skip zone/hidden/float restore on mobile
        if (state.hidden) {
            var el = document.getElementById(w.id); if (el) el.style.display = 'none';
            _wgtSyncGrid(w.id);  // collapse column if a hidden sidebar panel
        } else if (state.floating) {
            _widgetDetach(w.id, w.title);
        } else if (state.zone && state.zone !== 'home') {
            _widgetDockToZone(w.id, state.zone);
        }
    });
    _wgtRefreshZoneClasses();
    // Restore within-zone ordering (panels may have been docked before order was applied)
    _wgtApplyZoneOrders();
    // Apply infinite-canvas / viewport-bound CSS setting from localStorage
    _wgtApplyCanvasSetting();
    // Sync chat bar height on load so room-layout height is correct from the start
    _wgtSyncChatBar();
})();

// ============================================================
// Init
// ============================================================
const isMobile = window.innerWidth < 992;
document.getElementById('roomLayout').style.paddingBottom = isMobile ? '56px' : '48px';
initSignalR();
