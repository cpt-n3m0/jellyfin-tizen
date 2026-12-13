/*
 * Native video player for jellyfin-web on Samsung Tizen TVs, built on Samsung's AVPlay API.
 *
 * jellyfin-web loads it as a player plugin: tizen.js returns 'TizenAvPlayer' from
 * NativeShell.getPlugins(), and jellyfin-web's pluginManager calls window.TizenAvPlayer()
 * to get the class. With priority 0 it is chosen ahead of the HTML player (priority 1)
 * for the items it accepts (see canPlayItem).
 *
 * Phase 1 (see planned-improvements.md): play/pause/seek/stop, resume position,
 * progress events, on-screen controls, and errors that fall back to transcoding.
 * Audio track switching is phase 2. Subtitles are burned in by the server until phase 3.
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

        this._container = null;
        this._options = null;
        this._currentSrc = null;
        this._timeMs = 0;
        this._started = false;
        this._suspended = false;
        this._lastTimeUpdate = 0;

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
        return Promise.resolve(this._appHost.getDeviceProfile(item, options)).then(function (profile) {
            // Phase 1: this player can't draw subtitles yet, so have the server burn them in.
            // An unselected subtitle track costs nothing; selecting one makes the server transcode.
            profile.SubtitleProfiles = (profile.SubtitleProfiles || []).map(function (p) {
                return { Format: p.Format, Method: 'Encode' };
            });
            return profile;
        });
    };

    // ---- Playback ----

    TizenAvPlayer.prototype._ensureContainer = function () {
        injectStyles();

        if (!this._container) {
            var container = document.createElement('div');
            container.id = CONTAINER_ID;
            container.innerHTML = '<object type="application/avplayer"></object>';
            document.body.insertBefore(container, document.body.firstChild);
            this._container = container;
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
            onevent: function (type, data) {
                log('event', type, data);
            }
        };
    };

    TizenAvPlayer.prototype.play = function (options) {
        var self = this;

        // Switching streams (next item, bitrate or track change): replace the current
        // stream without reporting "stopped", as the HTML player does.
        self._closeAvplay();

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
        self._trigger('playing');

        if (self._options && self._options.fullscreen) {
            self._appRouter.showVideoOsd();
        }
    };

    TizenAvPlayer.prototype._ended = function () {
        var src = this._currentSrc;

        this._closeAvplay();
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

    // ---- Audio / subtitles (phases 2 and 3) ----

    TizenAvPlayer.prototype.canSetAudioStreamIndex = function () {
        return false;
    };
    TizenAvPlayer.prototype.setAudioStreamIndex = function () {};
    TizenAvPlayer.prototype.getSupportedAudioStreams = function () {
        return [];
    };
    TizenAvPlayer.prototype.setSubtitleStreamIndex = function () {};
    TizenAvPlayer.prototype.setSecondarySubtitleStreamIndex = function () {};
    TizenAvPlayer.prototype.getTextTracks = function () {
        return [];
    };
    TizenAvPlayer.prototype.resetSubtitleOffset = function () {};
    TizenAvPlayer.prototype.setSubtitleOffset = function () {};
    TizenAvPlayer.prototype.getSubtitleOffset = function () {
        return 0;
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
