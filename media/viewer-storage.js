(function (global) {
    'use strict';

    function removeUrlCredentials(rawUrl) {
        if (typeof rawUrl !== 'string' || !rawUrl) {
            return '';
        }
        try {
            const url = new URL(rawUrl);
            url.username = '';
            url.password = '';
            return url.toString();
        } catch {
            return '';
        }
    }

    function normalizeSavedForm(data) {
        if (data.rememberPass) {
            return data;
        }
        return {
            ...data,
            fullUrl: removeUrlCredentials(data.fullUrl),
            pass: ''
        };
    }

    global.omniMediaViewerStorage = Object.freeze({ normalizeSavedForm });
})(globalThis);
