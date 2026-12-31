/**
 * `pino-http` for the browser build: a middleware that passes every request on.
 */

function pinoHttp() {
    return (/** @type {unknown} */ _req, /** @type {unknown} */ _res, /** @type {() => void} */ next) => next();
}
pinoHttp.default = pinoHttp;

module.exports = pinoHttp;
