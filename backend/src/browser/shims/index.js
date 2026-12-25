/**
 * Node modules the browser build answers with these (`fs`, `crypto`, and the ones the
 * browser has no use for).
 */

const fs = require("./fs");
const crypto = require("./crypto");
const unavailable = require("./unavailable");

module.exports = {
    crypto,
    fs,
    unavailable,
};
