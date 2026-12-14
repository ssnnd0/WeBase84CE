"use strict";
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { makeHandlers } = require("./handlers");

const ACCESS_KEY = defineSecret("ACCESS_KEY");
const WOLFRAM_APPID = defineSecret("WOLFRAM_APPID");

/* Hosting rewrites /api/* to these, so the browser sees one origin and CORS stays off. */
const opts = { region: "us-central1", secrets: [ACCESS_KEY, WOLFRAM_APPID], maxInstances: 3, concurrency: 20, timeoutSeconds: 15, memory: "256MiB", cors: false };
const h = makeHandlers({ accessKey: () => ACCESS_KEY.value(), wolframId: () => WOLFRAM_APPID.value() });

exports.fetchPage = onRequest(opts, h.fetchPage);
exports.wolfram = onRequest(opts, h.wolfram);
