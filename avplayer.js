/*
 * Native video player for jellyfin-web on Samsung Tizen TVs, built on Samsung's AVPlay API.
 *
 * jellyfin-web loads it as a player plugin: tizen.js returns 'TizenAvPlayer' from
 * NativeShell.getPlugins(), and jellyfin-web's pluginManager calls window.TizenAvPlayer()
 * to get the class. With priority 0 it is chosen ahead of the HTML player (priority 1)
 * for the items it accepts (see canPlayItem).
 *
 * What it does (phases in planned-improvements.md):
 *  1. play/pause/seek/stop, resume position, progress events, on-screen controls,
 *     errors that fall back to transcoding, suspend/restore when the app is hidden
 *  2. audio track switching (setSelectTrack), so multi-track files can direct play
 *  3. text subtitles drawn over the video: tracks inside the file come from AVPlay's
 *     own demuxer, separate files from the server as JSON cues; bitmap subtitles
 *     (PGS/DVD) are burned in by the server
 *  4. transcoded HLS streams play through AVPlay as well
 *  5. after a new playback starts, the previous one's server transcode is stopped
 *
 * Turn it off without reinstalling:
 *   localStorage.setItem('tizen-avplayer-enabled', 'false')  (then restart the app)
 *
 * Written in ES5 so it runs on the older web engines of 2017+ TVs.
 */
(function () {
    'use strict';

    if (!window.webapis || !webapis.avplay) {
        console.log('[AVPlayer] webapis.avplay not available; native player disabled');
        return;
    }

    var STORAGE_KEY = 'tizen-avplayer-enabled';
    var CONTAINER_ID = 'tizenAvPlayerContainer';
    var ACTIVE_CLASS = 'tizen-avplayer-active';
    var TEXT_SUBTITLE_FORMATS = ['srt', 'subrip', 'ass', 'ssa', 'vtt', 'webvtt', 'mov_text', 'ttml', 'smi', 'sami', 'text'];
    var TIMEUPDATE_INTERVAL_MS = 250;

    var av = webapis.avplay;

    function isEnabled() {
        return localStorage.getItem(STORAGE_KEY) !== 'false';
    }

    function log() {
        var args = Array.prototype.slice.call(arguments);
        args.unshift('[AVPlayer]');
        console.log.apply(console, args);
    }

    function avState() {
        try {
            return av.getState();
        } catch (e) {
            return 'NONE';
        }
    }

    // AVPlay draws on a video plane *behind* the web page, so everything painted over
    // the player area must be transparent while it plays.
    function injectStyles() {
        if (document.getElementById('tizenAvPlayerStyles')) {
            return;
        }

        var style = document.createElement('style');
        style.id = 'tizenAvPlayerStyles';
        style.textContent = [
            '#' + CONTAINER_ID + ' { position: fixed; left: 0; top: 0; width: 100%; height: 100%; }',
            '#' + CONTAINER_ID + ' object { position: absolute; left: 0; top: 0; width: 100%; height: 100%; }',
            '#' + CONTAINER_ID + ' .tizenAvPlayerSubtitles { position: absolute; left: 5%; right: 5%; bottom: 7%;',
            '    text-align: center; color: #fff; font-size: 4.4vh; line-height: 1.25; font-family: sans-serif;',
            '    text-shadow: 0 0 0.15em #000, 0 0 0.15em #000, 0.06em 0.06em 0.12em #000; pointer-events: none; }',
            '#' + CONTAINER_ID + ' .tizenAvPlayerSubtitles span { background: rgba(0, 0, 0, 0.35); padding: 0 0.2em; }',
            'html.' + ACTIVE_CLASS + ', html.' + ACTIVE_CLASS + ' body,',
            'html.' + ACTIVE_CLASS + ' .skinBody, html.' + ACTIVE_CLASS + ' #reactRoot,',
            'html.' + ACTIVE_CLASS + ' .mainAnimatedPages, html.' + ACTIVE_CLASS + ' .videoOsdPage',
            '    { background: transparent !important; }',
            'html.' + ACTIVE_CLASS + ' .backdropContainer, html.' + ACTIVE_CLASS + ' .backgroundContainer',
            '    { display: none !important; }'
        ].join('\n');
        document.head.appendChild(style);
    }

    function videoStream(mediaSource) {
        var streams = (mediaSource && mediaSource.MediaStreams) || [];
        for (var i = 0; i < streams.length; i++) {
            if (streams[i].Type === 'Video') {
                return streams[i];
            }
        }
        return null;
    }

    function TizenAvPlayer(deps) {
        this.name = 'Tizen AVPlay';
        this.type = 'mediaplayer';
        this.id = 'tizenavplayer';
        this.priority = 0;
        this.isLocalPlayer = true;
        this.isFetching = false;

        this._events = deps.events;
        this._loading = deps.loading;
        this._appHost = deps.appHost;
        this._appRouter = deps.appRouter;
        this._playbackManager = deps.playbackManager;
        this._serverConnections = deps.ServerConnections;

        this._container = null;
        this._subtitleElem = null;
        this._options = null;
        this._profile = null;
        this._currentSrc = null;
        this._timeMs = 0;
        this._started = false;
        this._suspended = false;
        this._lastTimeUpdate = 0;

        // Subtitles drawn by this player: [{start, end, lines}] in ticks, sorted by start
        this._subtitleCues = null;
        this._subtitleIndex = -1;
        this._subtitleOffsetSec = 0;
        this._subtitleLoadToken = 0;
        this._embeddedSubtitles = false;
        this._embeddedCueTimer = null;
        this._shownCue = null;

        // Previous playback, so its server transcode can be cleaned up (phase 5)
        this._previousPlayback = null;

        var self = this;
        document.addEventListener('visibilitychange', function () {
            self._onVisibilityChange();
        });

        log('created');
    }

    TizenAvPlayer.prototype._trigger = function (name, args) {
        this._events.trigger(this, name, args || []);
    };

    // ---- Selection ----

    TizenAvPlayer.prototype.canPlayMediaType = function (mediaType) {
        return isEnabled() && (mediaType || '').toLowerCase() === 'video';
    };

    TizenAvPlayer.prototype.canPlayItem = function (item) {
        if (!isEnabled() || !item || item.MediaType !== 'Video') {
            return false;
        }

        // Live TV stays on the HTML player for now
        return ['TvChannel', 'Program', 'LiveTvProgram', 'LiveTvChannel'].indexOf(item.Type) === -1;
    };

    TizenAvPlayer.prototype.supportsPlayMethod = function () {
        return true;
    };

    TizenAvPlayer.prototype.getDeviceProfile = function (item, options) {
        var self = this;

        return Promise.resolve(self._appHost.getDeviceProfile(item, options)).then(function (profile) {
            // Audio: AVPlay can switch between audio tracks, unlike the TV's HTML5 video element.
            // jellyfin-web adds "IsSecondaryAudio = false" for Tizen 8+, which makes the server
            // transcode every file with more than one audio track. Drop it for this player.
            profile.CodecProfiles = (profile.CodecProfiles || []).map(function (cp) {
                if (cp.Type !== 'VideoAudio' || !cp.Conditions) {
                    return cp;
                }
                var copy = JSON.parse(JSON.stringify(cp));
                copy.Conditions = copy.Conditions.filter(function (c) {
                    return c.Property !== 'IsSecondaryAudio';
                });
                return copy;
            }).filter(function (cp) {
                return cp.Type !== 'VideoAudio' || (cp.Conditions && cp.Conditions.length);
            });

            // Subtitles:
            //  - text tracks inside the file: AVPlay reads them from the stream it is already
            //    playing and hands us each line (Embed), so the server doesn't have to read the
            //    whole file to extract them
            //  - separate subtitle files: the server converts them and this player fetches the
            //    cues (External)
            //  - bitmap formats (PGS, DVD, DVB): burned in by the server (Encode)
            profile.SubtitleProfiles = TEXT_SUBTITLE_FORMATS.map(function (f) {
                return { Format: f, Method: 'Embed' };
            }).concat([{ Format: 'vtt', Method: 'External' }]).concat(
                ['pgssub', 'pgs', 'sup', 'dvdsub', 'dvbsub', 'xsub', 'vobsub'].map(function (f) {
                    return { Format: f, Method: 'Encode' };
                })
            );

            self._profile = profile;
            return profile;
        });
    };

    // ---- Playback ----

    TizenAvPlayer.prototype._ensureContainer = function () {
        injectStyles();

        if (!this._container) {
            var container = document.createElement('div');
            container.id = CONTAINER_ID;
            container.innerHTML = '<object type="application/avplayer"></object><div class="tizenAvPlayerSubtitles"></div>';
            document.body.insertBefore(container, document.body.firstChild);
            this._container = container;
            this._subtitleElem = container.querySelector('.tizenAvPlayerSubtitles');
        }

        document.documentElement.classList.add(ACTIVE_CLASS);
    };

    TizenAvPlayer.prototype._closeAvplay = function () {
        var state = avState();
        if (state === 'NONE') {
            return;
        }

        try {
            if (state !== 'IDLE') {
                av.stop();
            }
        } catch (e) {
            log('stop failed', e);
        }

        try {
            av.close();
        } catch (e) {
            log('close failed', e);
        }
    };

    TizenAvPlayer.prototype._listener = function () {
        var self = this;

        return {
            onbufferingstart: function () {
                if (self._started) {
                    self._trigger('waiting');
                }
            },
            onbufferingcomplete: function () {
                if (self._started) {
                    self._trigger('playing');
                }
            },
            oncurrentplaytime: function (ms) {
                self._timeMs = ms;
                self._renderSubtitles();
                var now = Date.now();
                if (now - self._lastTimeUpdate >= TIMEUPDATE_INTERVAL_MS) {
                    self._lastTimeUpdate = now;
                    self._trigger('timeupdate');
                }
            },
            onstreamcompleted: function () {
                log('stream completed');
                self._ended();
            },
            onerror: function (type) {
                log('error', type);
                self._failed('MEDIA_DECODE_ERROR');
            },
            onsubtitlechange: function (duration, text) {
                self._showEmbeddedCue(text, duration);
            },
            onevent: function (type, data) {
                log('event', type, data);
            }
        };
    };

    TizenAvPlayer.prototype.play = function (options) {
        var self = this;

        // Switching streams (next item, bitrate or track change): replace the current
        // stream without reporting "stopped", as the HTML player does.
        self._rememberPlayback();
        self._closeAvplay();
        self._clearSubtitles();

        self._options = options;
        self._currentSrc = options.url;
        self._started = false;
        self._timeMs = 0;
        self._lastTimeUpdate = 0;

        self._ensureContainer();

        if (options.fullscreen) {
            self._loading.show();
        }

        log('play', options.playMethod, options.url.replace(/(ApiKey|api_key)=[^&]*/gi, '$1=***'));

        return new Promise(function (resolve, reject) {
            try {
                av.open(options.url);
                av.setDisplayRect(0, 0, window.innerWidth || 1920, window.innerHeight || 1080);
                av.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX');

                var video = videoStream(options.mediaSource);
                if (video && video.Width > 1920) {
                    try {
                        av.setStreamingProperty('SET_MODE_4K', 'TRUE');
                    } catch (e) {
                        log('SET_MODE_4K not supported', e);
                    }
                }

                av.setListener(self._listener());
            } catch (e) {
                log('open failed', e);
                self._closeAvplay();
                self._loading.hide();
                reject(e);
                return;
            }

            av.prepareAsync(function () {
                var startMs = Math.floor((options.playerStartPositionTicks || 0) / 10000);

                var start = function () {
                    try {
                        av.play();
                    } catch (e) {
                        self._closeAvplay();
                        self._loading.hide();
                        reject(e);
                        return;
                    }

                    self._timeMs = startMs;
                    self._onStarted();
                    resolve();
                };

                if (startMs > 0) {
                    av.seekTo(startMs, start, function (e) {
                        log('initial seek failed, starting from 0', e);
                        start();
                    });
                } else {
                    start();
                }
            }, function (e) {
                log('prepare failed', e);
                self._closeAvplay();
                self._loading.hide();
                reject(e);
            });
        });
    };

    TizenAvPlayer.prototype._onStarted = function () {
        var self = this;

        self._started = true;
        self._loading.hide();

        var options = self._options;
        var mediaSource = options && options.mediaSource;

        // Phase 2: pick the audio track the server chose (language preference / default).
        // For transcodes the server already put the right track in the stream.
        if (mediaSource && options.playMethod !== 'Transcode' && mediaSource.DefaultAudioStreamIndex != null) {
            self.setAudioStreamIndex(mediaSource.DefaultAudioStreamIndex);
        }

        // Phase 3: show the default subtitle track if it's one this player draws
        if (mediaSource && mediaSource.DefaultSubtitleStreamIndex != null && mediaSource.DefaultSubtitleStreamIndex >= 0) {
            var sub = self._findStream(mediaSource.DefaultSubtitleStreamIndex);
            if (sub && (sub.DeliveryMethod === 'External' || sub.DeliveryMethod === 'Embed')) {
                self.setSubtitleStreamIndex(sub.Index);
            }
        }

        self._trigger('playing');

        if (options && options.fullscreen) {
            self._appRouter.showVideoOsd();
        }

        self._cleanupPreviousTranscode();
    };

    TizenAvPlayer.prototype._rememberPlayback = function () {
        var o = this._options;
        if (o && o.playSessionId && o.item) {
            this._previousPlayback = { playSessionId: o.playSessionId, serverId: o.item.ServerId };
        }
    };

    // Phase 5 safety net: make sure the previous film's transcode is gone once the new one
    // plays. jellyfin-web reports "stopped", but a request that arrives late can make the
    // server restart the old transcode (seen when the server was slow), so ask again a bit later.
    TizenAvPlayer.prototype._cleanupPreviousTranscode = function () {
        var prev = this._previousPlayback;
        var current = this._options;
        this._previousPlayback = null;

        if (!prev || !current || prev.playSessionId === current.playSessionId) {
            return;
        }

        var apiClient = this._serverConnections.getApiClient(prev.serverId);
        if (!apiClient) {
            return;
        }

        var stopOld = function () {
            apiClient.ajax({
                type: 'DELETE',
                url: apiClient.getUrl('Videos/ActiveEncodings', {
                    deviceId: apiClient.deviceId(),
                    playSessionId: prev.playSessionId
                })
            }).then(function () {
                log('cleaned up previous transcode', prev.playSessionId);
            }, function (e) {
                log('previous transcode cleanup failed', e);
            });
        };

        stopOld();
        setTimeout(stopOld, 30000);
    };

    TizenAvPlayer.prototype._ended = function () {
        var src = this._currentSrc;

        this._rememberPlayback();
        this._closeAvplay();
        this._clearSubtitles();
        this._currentSrc = null;
        this._started = false;

        this._trigger('stopped', [{ src: src }]);
    };

    TizenAvPlayer.prototype._failed = function (type) {
        this._closeAvplay();
        this._started = false;
        this._loading.hide();
        this._trigger('error', [{ type: type }]);
    };

    TizenAvPlayer.prototype.stop = function (destroyPlayer) {
        log('stop', destroyPlayer ? '(destroy)' : '');

        if (this._currentSrc) {
            this._ended();
        } else {
            this._closeAvplay();
        }

        if (destroyPlayer) {
            this.destroy();
        }

        return Promise.resolve();
    };

    TizenAvPlayer.prototype.destroy = function () {
        this._closeAvplay();
        this._clearSubtitles();
        this._subtitleElem = null;

        if (this._container && this._container.parentNode) {
            this._container.parentNode.removeChild(this._container);
        }
        this._container = null;
        this._options = null;
        this._currentSrc = null;

        document.documentElement.classList.remove(ACTIVE_CLASS);
    };

    TizenAvPlayer.prototype._onVisibilityChange = function () {
        var state = avState();

        if (document.hidden) {
            if (state === 'PLAYING' || state === 'PAUSED') {
                try {
                    av.suspend();
                    this._suspended = true;
                    log('suspended');
                } catch (e) {
                    log('suspend failed', e);
                }
            }
        } else if (this._suspended) {
            this._suspended = false;
            try {
                av.restore();
                log('restored');
            } catch (e) {
                log('restore failed', e);
                this._failed('NETWORK_ERROR');
            }
        }
    };

    // ---- Position ----

    TizenAvPlayer.prototype.currentTime = function (val) {
        var self = this;

        if (val != null) {
            var target = Math.max(0, Math.floor(val));
            self._timeMs = target;
            self._showEmbeddedCue(null);
            try {
                av.seekTo(target, function () {
                    self._trigger('timeupdate');
                }, function (e) {
                    log('seek failed', e);
                });
            } catch (e) {
                log('seek failed', e);
            }
            return;
        }

        return self._timeMs;
    };

    TizenAvPlayer.prototype.duration = function () {
        try {
            var d = av.getDuration();
            if (d > 0) {
                return d;
            }
        } catch (e) {
            // not prepared yet
        }

        var ticks = this._options && this._options.mediaSource && this._options.mediaSource.RunTimeTicks;
        return ticks ? ticks / 10000 : null;
    };

    TizenAvPlayer.prototype.seekable = function () {
        return !!this.duration();
    };

    TizenAvPlayer.prototype.getBufferedRanges = function () {
        return [];
    };

    TizenAvPlayer.prototype.currentSrc = function () {
        return this._currentSrc;
    };

    // ---- Pause / resume ----

    TizenAvPlayer.prototype.pause = function () {
        if (avState() === 'PLAYING') {
            av.pause();
            this._trigger('pause');
        }
    };

    TizenAvPlayer.prototype.unpause = function () {
        var state = avState();
        if (state === 'PAUSED' || state === 'READY') {
            av.play();
            this._trigger('unpause');
        }
    };

    TizenAvPlayer.prototype.resume = function () {
        this.unpause();
    };

    TizenAvPlayer.prototype.paused = function () {
        return avState() === 'PAUSED';
    };

    // ---- Audio tracks (phase 2) ----

    function includesAny(list, value) {
        var listParts = (list || '').toLowerCase().split(',');
        var valueParts = (value || '').toLowerCase().split(',');
        for (var i = 0; i < valueParts.length; i++) {
            if (valueParts[i] && listParts.indexOf(valueParts[i]) !== -1) {
                return true;
            }
        }
        return false;
    }

    TizenAvPlayer.prototype._findStream = function (index) {
        var streams = (this._options && this._options.mediaSource && this._options.mediaSource.MediaStreams) || [];
        for (var i = 0; i < streams.length; i++) {
            if (streams[i].Index === index) {
                return streams[i];
            }
        }
        return null;
    };

    // Audio streams inside the file, in file order (this is the order AVPlay lists them in)
    TizenAvPlayer.prototype._fileAudioStreams = function () {
        var streams = (this._options && this._options.mediaSource && this._options.mediaSource.MediaStreams) || [];
        return streams.filter(function (s) {
            return s.Type === 'Audio' && !s.IsExternal;
        }).sort(function (a, b) {
            return a.Index - b.Index;
        });
    };

    TizenAvPlayer.prototype.canSetAudioStreamIndex = function () {
        return true;
    };

    TizenAvPlayer.prototype.isAudioStreamSupported = function (stream, profile, container) {
        var codec = (stream.Codec || '').toLowerCase();
        if (!codec || !profile) {
            return true;
        }
        return (profile.DirectPlayProfiles || []).some(function (p) {
            return p.Type === 'Video' && includesAny(p.Container, container) && includesAny(p.AudioCodec, codec);
        });
    };

    TizenAvPlayer.prototype.getSupportedAudioStreams = function () {
        var self = this;
        var mediaSource = self._options && self._options.mediaSource;
        if (!mediaSource) {
            return [];
        }
        return self._fileAudioStreams().filter(function (s) {
            return self.isAudioStreamSupported(s, self._profile, mediaSource.Container);
        });
    };

    TizenAvPlayer.prototype.setAudioStreamIndex = function (index) {
        if (!this._options || this._options.playMethod === 'Transcode') {
            // The server picks the audio track for transcodes (jellyfin-web changes the stream)
            return;
        }

        var fileAudio = this._fileAudioStreams();
        var position = -1;
        for (var i = 0; i < fileAudio.length; i++) {
            if (fileAudio[i].Index === index) {
                position = i;
                break;
            }
        }

        var avTracks;
        try {
            avTracks = av.getTotalTrackInfo().filter(function (t) {
                return t.type === 'AUDIO';
            });
        } catch (e) {
            log('getTotalTrackInfo failed', e);
            return;
        }

        if (position < 0 || position >= avTracks.length) {
            log('audio stream', index, 'not found (position', position, 'of', avTracks.length, 'AVPlay tracks)');
            return;
        }

        try {
            av.setSelectTrack('AUDIO', avTracks[position].index);
            log('audio track ->', index, '(AVPlay track', avTracks[position].index + ',', avTracks[position].extra_info + ')');
        } catch (e) {
            log('setSelectTrack failed', e);
        }
    };

    // ---- Subtitles (phase 3) ----
    // Both kinds are drawn in a layer above the video plane:
    //  - Embed: text tracks inside the file. AVPlay demuxes them from the stream it is playing
    //    and calls onsubtitlechange(duration, text) for each line.
    //  - External: separate subtitle files, fetched from the server as JSON cues (the same data
    //    the HTML player uses).

    TizenAvPlayer.prototype._clearSubtitles = function () {
        this._subtitleLoadToken++;
        this._subtitleCues = null;
        this._subtitleIndex = -1;
        this._shownCue = null;
        if (this._embeddedSubtitles) {
            this._embeddedSubtitles = false;
            try {
                av.setSilentSubtitle(true);
            } catch (e) {
                // no subtitle track selected, or the player is closed
            }
        }
        this._showEmbeddedCue(null);
    };

    // AVPlay text for an ASS/SSA track may still carry the event fields
    // (ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text)
    var ASS_EVENT_FIELDS = /^\d+,\d*,[^,]*,[^,]*,\d*,\d*,\d*,[^,]*,/;

    function cueLines(text) {
        return (text || '')
            .replace(/\u0000/g, '')
            .replace(ASS_EVENT_FIELDS, '')
            .replace(/\{\\[^}]*\}/g, '')           // ASS override tags, e.g. {\i1}
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<\/?[a-z][^>]*>/gi, '')       // HTML-ish tags, e.g. <i>
            .replace(/\r/g, '')
            .split(/\\N|\\n|\n/)
            .map(function (line) {
                return line.trim();
            })
            .filter(function (line) {
                return line.length > 0;
            });
    }

    function drawLines(elem, lines) {
        elem.innerHTML = '';
        lines.forEach(function (line, i) {
            if (i > 0) {
                elem.appendChild(document.createElement('br'));
            }
            var span = document.createElement('span');
            span.textContent = line;
            elem.appendChild(span);
        });
    }

    // A line from AVPlay's embedded subtitle track; null clears it
    TizenAvPlayer.prototype._showEmbeddedCue = function (text, durationMs) {
        var self = this;

        clearTimeout(self._embeddedCueTimer);
        if (!self._subtitleElem || (self._subtitleCues && text != null)) {
            return;
        }
        if (text == null || !self._embeddedSubtitles) {
            if (!self._subtitleCues) {
                self._subtitleElem.innerHTML = '';
            }
            return;
        }

        drawLines(self._subtitleElem, cueLines(text));

        if (durationMs > 0) {
            self._embeddedCueTimer = setTimeout(function () {
                self._subtitleElem && (self._subtitleElem.innerHTML = '');
            }, durationMs);
        }
    };

    // Embedded subtitle stream (Jellyfin index) -> AVPlay TEXT track index.
    // AVPlay lists tracks in file order, as Jellyfin numbers them.
    TizenAvPlayer.prototype._avplaySubtitleTrack = function (stream) {
        var avTracks;
        try {
            avTracks = av.getTotalTrackInfo().filter(function (t) {
                return t.type === 'TEXT';
            });
        } catch (e) {
            log('getTotalTrackInfo failed', e);
            return null;
        }

        var all = ((this._options.mediaSource || {}).MediaStreams || []).filter(function (s) {
            return s.Type === 'Subtitle' && !s.IsExternal;
        }).sort(function (a, b) {
            return a.Index - b.Index;
        });
        var textOnly = all.filter(function (s) {
            return s.IsTextSubtitleStream;
        });

        // AVPlay may list every subtitle track, or only the text ones
        var candidates = avTracks.length === all.length ? all : avTracks.length === textOnly.length ? textOnly : null;
        if (!candidates) {
            log('cannot match subtitle tracks: AVPlay has', avTracks.length, 'file has', all.length, '(' + textOnly.length + ' text)');
            return null;
        }

        for (var i = 0; i < candidates.length; i++) {
            if (candidates[i].Index === stream.Index) {
                return avTracks[i].index;
            }
        }
        return null;
    };

    TizenAvPlayer.prototype.setSubtitleStreamIndex = function (index) {
        var self = this;

        self._clearSubtitles();

        if (index == null || index < 0 || !self._options) {
            return;
        }

        var stream = self._findStream(index);

        if (stream && stream.DeliveryMethod === 'Embed' && self._options.playMethod !== 'Transcode') {
            var avIndex = self._avplaySubtitleTrack(stream);
            if (avIndex == null) {
                return;
            }
            try {
                av.setSelectTrack('TEXT', avIndex);
                av.setSilentSubtitle(false);
                self._embeddedSubtitles = true;
                self._subtitleIndex = index;
                log('subtitle track ->', index, '(AVPlay track', avIndex + ')');
            } catch (e) {
                log('selecting subtitle track failed', e);
            }
            return;
        }

        if (!stream || stream.DeliveryMethod !== 'External' || !stream.DeliveryUrl) {
            log('subtitle stream', index, 'is not drawn by this player (delivery', stream && stream.DeliveryMethod + ')');
            return;
        }

        self._subtitleIndex = index;
        var token = self._subtitleLoadToken;
        var url = self._playbackManager.getSubtitleUrl(stream, self._options.item.ServerId).replace('.vtt', '.js');

        fetch(url).then(function (response) {
            if (!response.ok) {
                throw new Error('HTTP ' + response.status);
            }
            return response.json();
        }).then(function (data) {
            if (token !== self._subtitleLoadToken) {
                return; // another track was chosen meanwhile
            }
            self._subtitleCues = (data.TrackEvents || []).map(function (e) {
                return { start: e.StartPositionTicks, end: e.EndPositionTicks, lines: cueLines(e.Text) };
            }).sort(function (a, b) {
                return a.start - b.start;
            });
            log('subtitles loaded:', self._subtitleCues.length, 'cues for stream', index);
            self._renderSubtitles();
        }).catch(function (e) {
            log('subtitle load failed', e);
        });
    };

    TizenAvPlayer.prototype._renderSubtitles = function () {
        var cues = this._subtitleCues;
        var elem = this._subtitleElem;
        if (!cues || !elem) {
            return;
        }

        var offsetTicks = (this._options && this._options.transcodingOffsetTicks) || 0;
        var t = this._timeMs * 10000 + offsetTicks - this._subtitleOffsetSec * 10000000;

        // Last cue starting at or before t (binary search)
        var lo = 0;
        var hi = cues.length - 1;
        var found = -1;
        while (lo <= hi) {
            var mid = (lo + hi) >> 1;
            if (cues[mid].start <= t) {
                found = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }

        var cue = found >= 0 && cues[found].end > t ? cues[found] : null;
        if (cue === this._shownCue) {
            return;
        }
        this._shownCue = cue;

        elem.innerHTML = '';
        if (!cue) {
            return;
        }
        drawLines(elem, cue.lines);
    };

    TizenAvPlayer.prototype.setSecondarySubtitleStreamIndex = function () {};
    TizenAvPlayer.prototype.getTextTracks = function () {
        return [];
    };
    TizenAvPlayer.prototype.resetSubtitleOffset = function () {
        this._subtitleOffsetSec = 0;
        if (this._embeddedSubtitles) {
            try {
                av.setSubtitlePosition(0);
            } catch (e) {
                // ignore
            }
        }
    };
    TizenAvPlayer.prototype.setSubtitleOffset = function (offset) {
        this._subtitleOffsetSec = parseFloat(offset) || 0;
        if (this._embeddedSubtitles) {
            try {
                av.setSubtitlePosition(Math.round(this._subtitleOffsetSec * 1000));
            } catch (e) {
                log('setSubtitlePosition failed', e);
            }
        }
        this._shownCue = null;
        this._renderSubtitles();
    };
    TizenAvPlayer.prototype.getSubtitleOffset = function () {
        return this._subtitleOffsetSec;
    };
    TizenAvPlayer.prototype.enableShowingSubtitleOffset = function () {};
    TizenAvPlayer.prototype.disableShowingSubtitleOffset = function () {};
    TizenAvPlayer.prototype.isShowingSubtitleOffsetEnabled = function () {
        return false;
    };

    // ---- Volume: the TV's own volume keys are used (physicalvolumecontrol) ----

    TizenAvPlayer.prototype.setVolume = function () {};
    TizenAvPlayer.prototype.getVolume = function () {
        return 100;
    };
    TizenAvPlayer.prototype.volumeUp = function () {};
    TizenAvPlayer.prototype.volumeDown = function () {};
    TizenAvPlayer.prototype.setMute = function () {};
    TizenAvPlayer.prototype.isMuted = function () {
        return false;
    };

    // ---- Features this player doesn't offer ----

    TizenAvPlayer.prototype.supports = function () {
        return false;
    };
    TizenAvPlayer.prototype.getPlaybackRate = function () {
        return 1;
    };
    TizenAvPlayer.prototype.setPlaybackRate = function () {};
    TizenAvPlayer.prototype.getSupportedPlaybackRates = function () {
        return [];
    };
    TizenAvPlayer.prototype.getAspectRatio = function () {
        return 'auto';
    };
    TizenAvPlayer.prototype.setAspectRatio = function () {};
    TizenAvPlayer.prototype.getSupportedAspectRatios = function () {
        return [];
    };
    TizenAvPlayer.prototype.setBrightness = function () {};
    TizenAvPlayer.prototype.getBrightness = function () {
        return 100;
    };
    TizenAvPlayer.prototype.setPictureInPictureEnabled = function () {};
    TizenAvPlayer.prototype.isPictureInPictureEnabled = function () {
        return false;
    };
    TizenAvPlayer.prototype.togglePictureInPicture = function () {};
    TizenAvPlayer.prototype.setAirPlayEnabled = function () {};
    TizenAvPlayer.prototype.isAirPlayEnabled = function () {
        return false;
    };
    TizenAvPlayer.prototype.toggleAirPlay = function () {};

    TizenAvPlayer.prototype.getStats = function () {
        var stats = [{ label: 'Player', value: 'Tizen AVPlay (native)' }];

        try {
            av.getCurrentStreamInfo().forEach(function (s) {
                var info = {};
                try {
                    info = JSON.parse(s.extra_info);
                } catch (e) {
                    // keep empty
                }
                if (s.type === 'VIDEO') {
                    stats.push({ label: 'Video', value: (info.Width || '?') + 'x' + (info.Height || '?') + ' ' + (info.fourCC || '') });
                } else if (s.type === 'AUDIO') {
                    stats.push({ label: 'Audio', value: (info.language || '') + ' ' + (info.fourCC || '') + ' ' + (info.channels || '?') + 'ch' });
                }
            });
        } catch (e) {
            // not playing
        }

        return Promise.resolve({ categories: [{ type: 'media', stats: stats }] });
    };

    // jellyfin-web's pluginManager awaits window[name]() and expects the plugin class back
    window.TizenAvPlayer = function () {
        return TizenAvPlayer;
    };
})();
