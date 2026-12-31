/**
 * The canonical bootstrap slot under the Skrynia transport (decision D3).
 *
 * Canonical bootstrap exists only to bring a pre-Journal database into a Journal cohort.
 * Volodyslav carries no pre-Journal database over vau.place: such a device is updated
 * through Git first. So this source never observes or publishes a slot; it reports why,
 * the startup gate reports the bootstrap as unresolved, and the pre-Journal database
 * stays as it is. A database that already retains Journal records never reaches it.
 */

const { makeCohortBootstrapSource } = require('../journal');
const { JournalRequiredError } = require('./errors');

const REFUSAL = 'a pre-Journal database is not carried over vau.place; update this device through Git first';

/** @returns {ReturnType<typeof makeCohortBootstrapSource>} */
function skryniaCanonicalBootstrapSource() {
    return makeCohortBootstrapSource({
        async queryCanonicalBootstrap() {
            throw new JournalRequiredError(REFUSAL);
        },
        async publishCanonicalBootstrapIfAbsent() {
            throw new JournalRequiredError(REFUSAL);
        },
    });
}

module.exports = {
    skryniaCanonicalBootstrapSource,
};
