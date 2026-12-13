(function () {
    'use strict';

    console.log('Tizen adapter');

    // Similar to jellyfin-web
    function generateDeviceId() {
        return btoa([navigator.userAgent, new Date().getTime()].join('|')).replace(/=/g, '1');
    }

    function getDeviceId() {
        // Use variable '_deviceId2' to mimic jellyfin-web

        var deviceId = localStorage.getItem('_deviceId2');

        if (!deviceId) {
            deviceId = generateDeviceId();
            localStorage.setItem('_deviceId2', deviceId);
        }

        return deviceId;
    }

    var AppInfo = {
        deviceId: getDeviceId(),
        deviceName: 'Samsung Smart TV',
        appName: 'Jellyfin for Tizen',
        appVersion: tizen.application.getCurrentApplication().appInfo.version
    };

    // List of supported features
    var SupportedFeatures = [
        'exit',
        'exitmenu',
        'externallinkdisplay',
        'htmlaudioautoplay',
        'htmlvideoautoplay',
        'physicalvolumecontrol',
        'displaylanguage',
        'otherapppromotions',
        'targetblank',
        'screensaver',
        'multiserver',
        'subtitleappearancesettings',
        'subtitleburnsettings'
    ];

    // Ask the TV what it can do, so jellyfin-web doesn't have to assume.
    // Every probe is optional: if an API is missing or throws on a given
    // model/firmware, the option is left undefined and jellyfin-web falls
    // back to its own Tizen defaults.
    var capabilities;

    function safeCall(fn, label) {
        try {
            return fn();
        } catch (e) {
            console.warn('Capability probe failed: ' + label, e);
            return undefined;
        }
    }

    function getCapabilities() {
        if (capabilities) {
            return capabilities;
        }

        var productinfo = window.webapis && webapis.productinfo;
        var avinfo = window.webapis && webapis.avinfo;

        var is8K = !!(productinfo && typeof productinfo.is8KPanelSupported === 'function'
            && safeCall(function () { return productinfo.is8KPanelSupported(); }, 'is8KPanelSupported'));
        var uhdAnswer;
        if (productinfo && typeof productinfo.isUdPanelSupported === 'function') {
            uhdAnswer = safeCall(function () { return productinfo.isUdPanelSupported(); }, 'isUdPanelSupported');
        }
        var isUhd = is8K || uhdAnswer === true;
        // Only trust the panel size if the TV actually answered
        var panelKnown = is8K || typeof uhdAnswer === 'boolean';

        var supportsHdr;
        if (avinfo && typeof avinfo.isHdrTvSupport === 'function') {
            supportsHdr = safeCall(function () { return avinfo.isHdrTvSupport(); }, 'isHdrTvSupport');
        }

        capabilities = {
            model: productinfo && typeof productinfo.getModel === 'function'
                ? safeCall(function () { return productinfo.getModel(); }, 'getModel') : undefined,
            firmware: productinfo && typeof productinfo.getFirmware === 'function'
                ? safeCall(function () { return productinfo.getFirmware(); }, 'getFirmware') : undefined,
            is8K: is8K,
            isUhd: isUhd,
            // Panel width, used to stop the server sending video the panel can't show
            // natively (e.g. 4K files to a 1080p TV, which often fail to decode).
            // Left undefined when unknown, so jellyfin-web keeps its own default.
            maxVideoWidth: panelKnown ? (is8K ? 7680 : (isUhd ? 3840 : 1920)) : undefined,
            // true/false only when the TV actually answered; otherwise undefined
            supportsHdr: typeof supportsHdr === 'boolean' ? supportsHdr : undefined
        };

        console.log('TV capabilities', capabilities);

        return capabilities;
    }

    function getProfileOptions() {
        var caps = getCapabilities();
        var options = {
            enableMkvProgressive: false,
            enableSsaRender: true
        };

        if (caps.maxVideoWidth) {
            options.maxVideoWidth = caps.maxVideoWidth;
        }

        // Only override jellyfin-web's "every Tizen TV is HDR" assumption when
        // the TV explicitly says it isn't. With HDR off, jellyfin-web also stops
        // advertising HLG and the Dolby Vision HDR fallbacks, so the server tone-maps.
        if (caps.supportsHdr === false) {
            options.supportsHdr10 = false;
            options.supportsHlg = false;
        }

        return options;
    }

    // Remove things the TV's web engine claims it can play but its decoder can't.
    function fixProfile(profile) {
        if (!profile || !profile.DirectPlayProfiles) {
            return profile;
        }

        // Samsung's canPlayType() says "probably" for Opus/Ogg audio, but the decoder
        // fails on real files (jellyfin-tizen#130, #217, PR #431). Dropping the
        // direct-play entries makes the server transcode to AAC/MP3 instead.
        // This covers bare .opus/.ogg files and Opus inside WebM audio.
        var badAudioContainers = ['opus', 'ogg', 'oga'];

        profile.DirectPlayProfiles = profile.DirectPlayProfiles.filter(function (p) {
            if (p.Type !== 'Audio') {
                return true;
            }

            if (badAudioContainers.indexOf(p.Container) !== -1) {
                return false;
            }

            if (p.AudioCodec) {
                var codecs = p.AudioCodec.split(',').filter(function (c) { return c !== 'opus'; });
                if (!codecs.length) {
                    return false;
                }
                p.AudioCodec = codecs.join(',');
            }

            return true;
        });

        return profile;
    }

    var systeminfo;

    function getSystemInfo() {
        if (systeminfo) {
            return Promise.resolve(systeminfo);
        }

        return new Promise(function (resolve) {
            tizen.systeminfo.getPropertyValue('DISPLAY', function (result) {
                var caps = getCapabilities();
                var devicePixelRatio = caps.is8K ? 4 : (caps.isUhd ? 2 : 1);

                systeminfo = Object.assign({}, result, {
                    resolutionWidth: Math.floor(result.resolutionWidth * devicePixelRatio),
                    resolutionHeight: Math.floor(result.resolutionHeight * devicePixelRatio)
                });

                resolve(systeminfo)
            });
        });
    }

    function postMessage() {
        console.log.apply(console, arguments);
    }

    window.NativeShell = {
        AppHost: {
            init: function () {
                postMessage('AppHost.init', AppInfo);
                return getSystemInfo().then(function () {
                    return Promise.resolve(AppInfo);
                });
            },

            appName: function () {
                postMessage('AppHost.appName', AppInfo.appName);
                return AppInfo.appName;
            },

            appVersion: function () {
                postMessage('AppHost.appVersion', AppInfo.appVersion);
                return AppInfo.appVersion;
            },

            deviceId: function () {
                postMessage('AppHost.deviceId', AppInfo.deviceId);
                return AppInfo.deviceId;
            },

            deviceName: function () {
                postMessage('AppHost.deviceName', AppInfo.deviceName);
                return AppInfo.deviceName;
            },

            exit: function () {
                postMessage('AppHost.exit');
                tizen.application.getCurrentApplication().exit();
            },

            getDefaultLayout: function () {
                postMessage('AppHost.getDefaultLayout', 'tv');
                return 'tv';
            },

            getDeviceProfile: function (profileBuilder) {
                postMessage('AppHost.getDeviceProfile');
                return fixProfile(profileBuilder(getProfileOptions()));
            },

            getSyncProfile: function (profileBuilder) {
                postMessage('AppHost.getSyncProfile');
                var options = getProfileOptions();
                delete options.enableSsaRender;
                return fixProfile(profileBuilder(options));
            },

            screen: function () {
                return systeminfo ? {
                    width: systeminfo.resolutionWidth,
                    height: systeminfo.resolutionHeight
                } : null;
            },

            supports: function (command) {
                var isSupported = command && SupportedFeatures.indexOf(command.toLowerCase()) != -1;
                postMessage('AppHost.supports', {
                    command: command,
                    isSupported: isSupported
                });
                return isSupported;
            }
        },

        downloadFile: function (url) {
            postMessage('downloadFile', { url: url });
        },

        enableFullscreen: function () {
            postMessage('enableFullscreen');
        },

        disableFullscreen: function () {
            postMessage('disableFullscreen');
        },

        getPlugins: function () {
            // Native AVPlay video player (avplayer.js); it can be switched off with
            // localStorage 'tizen-avplayer-enabled' = 'false'
            var plugins = [];
            if (typeof window.TizenAvPlayer === 'function' && localStorage.getItem('tizen-avplayer-enabled') !== 'false') {
                plugins.push('TizenAvPlayer');
            }
            postMessage('getPlugins', plugins);
            return plugins;
        },

        openUrl: function (url, target) {
            postMessage('openUrl', {
                url: url,
                target: target
            });
        },

        updateMediaSession: function (mediaInfo) {
            postMessage('updateMediaSession', { mediaInfo: mediaInfo });
        },

        hideMediaSession: function () {
            postMessage('hideMediaSession');
        }
    };

    window.addEventListener('load', function () {
        tizen.tvinputdevice.registerKey('MediaPlay');
        tizen.tvinputdevice.registerKey('MediaPause');
        tizen.tvinputdevice.registerKey('MediaStop');
        tizen.tvinputdevice.registerKey('MediaTrackPrevious');
        tizen.tvinputdevice.registerKey('MediaTrackNext');
        tizen.tvinputdevice.registerKey('MediaRewind');
        tizen.tvinputdevice.registerKey('MediaFastForward');
    });

    function updateKeys() {
        if (location.hash.indexOf('/queue') !== -1 || location.hash.indexOf('/video') !== -1) {
            // Disable on-screen playback control, if available on the page
            tizen.tvinputdevice.registerKey('MediaPlayPause');
        } else {
            tizen.tvinputdevice.unregisterKey('MediaPlayPause');
        }
    }

    window.addEventListener('viewshow', updateKeys);
})();
