'use strict';

const { Platform, PLUGIN_NAME, PLATFORM_NAME } = require('./lib/platform');

/** @param {any} api Homebridge's API object. */
module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, Platform);
};
