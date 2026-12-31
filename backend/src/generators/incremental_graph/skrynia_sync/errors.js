/**
 * The states in which Skrynia synchronization stops on purpose
 * (`docs/specs/skrynia-failure-and-offline.md`). Each one could otherwise break a Journal
 * guarantee, so the transport reports it instead of guessing.
 */

class SkryniaSyncError extends Error {
    /**
     * @param {string} name
     * @param {string} message
     */
    constructor(name, message) {
        super(message);
        this.name = name;
    }
}

/**
 * Something other than this installation wrote this device's folder: its state is
 * neither the one this device published nor the one it just sent.
 */
class FolderTakenError extends SkryniaSyncError {
    /** @param {string} device */
    constructor(device) {
        super('FolderTakenError', `the device folder ${device} is used by another installation; join as a new device`);
        this.device = device;
    }
}

/** The local database is behind its own published state. */
class PublishRegressError extends SkryniaSyncError {
    /**
     * @param {string} author
     * @param {string} published
     * @param {string} local
     */
    constructor(author, published, local) {
        super('PublishRegressError',
            `the local database holds ${author} up to ${local}, behind its own published ${published}; join again as a new device`);
        this.author = author;
    }
}

/** The local copy of the last published record of an author is missing or different. */
class LocalRollbackError extends SkryniaSyncError {
    /**
     * @param {string} author
     * @param {string} sequence
     */
    constructor(author, sequence) {
        super('LocalRollbackError',
            `the local database lost record ${author}:${sequence} after it was published; join again as a new device`);
        this.author = author;
        this.sequence = sequence;
    }
}

/** The store's copy of this device's state is older than the one this device confirmed. */
class StoreRegressError extends SkryniaSyncError {
    /**
     * @param {number} storeCounter
     * @param {number} localCounter
     */
    constructor(storeCounter, localCounter) {
        super('StoreRegressError',
            `vau.place holds state ${storeCounter} of this device, older than its confirmed ${localCounter}; ` +
            'the store may have been restored from a backup, and publishing waits for your decision');
        this.storeCounter = storeCounter;
        this.localCounter = localCounter;
    }
}

/** An object in the store does not hold what its name or its reference promises. */
class StoreIntegrityError extends SkryniaSyncError {
    /** @param {string} message */
    constructor(message) {
        super('StoreIntegrityError', message);
    }
}

/** A peer's state moved backwards or forked relative to what this device saw before. */
class PeerRegressError extends SkryniaSyncError {
    /**
     * @param {string} device
     * @param {string} message
     */
    constructor(device, message) {
        super('PeerRegressError', `device ${device}: ${message}`);
        this.device = device;
    }
}

/** This database's writer is not the writer the device folder is registered to. */
class WriterMismatchError extends SkryniaSyncError {
    /**
     * @param {string} device
     * @param {string} registered
     * @param {string} local
     */
    constructor(device, registered, local) {
        super('WriterMismatchError',
            `device folder ${device} belongs to writer ${registered}, but this database is writer ${local}`);
        this.device = device;
    }
}

/** A peer or the receiver has no Journal state; pre-Journal databases are not carried (decision D3). */
class JournalRequiredError extends SkryniaSyncError {
    /** @param {string} message */
    constructor(message) {
        super('JournalRequiredError', message);
    }
}

/** The transport was asked to work before this device was joined. */
class NotJoinedError extends SkryniaSyncError {
    constructor() {
        super('NotJoinedError', 'this installation has not joined a Volodyslav folder on vau.place');
    }
}

/**
 * @param {unknown} object
 * @returns {object is SkryniaSyncError}
 */
function isSkryniaSyncError(object) {
    return object instanceof SkryniaSyncError;
}

/** @param {unknown} object @returns {object is FolderTakenError} */
function isFolderTakenError(object) { return object instanceof FolderTakenError; }
/** @param {unknown} object @returns {object is PublishRegressError} */
function isPublishRegressError(object) { return object instanceof PublishRegressError; }
/** @param {unknown} object @returns {object is LocalRollbackError} */
function isLocalRollbackError(object) { return object instanceof LocalRollbackError; }
/** @param {unknown} object @returns {object is StoreRegressError} */
function isStoreRegressError(object) { return object instanceof StoreRegressError; }
/** @param {unknown} object @returns {object is StoreIntegrityError} */
function isStoreIntegrityError(object) { return object instanceof StoreIntegrityError; }
/** @param {unknown} object @returns {object is PeerRegressError} */
function isPeerRegressError(object) { return object instanceof PeerRegressError; }
/** @param {unknown} object @returns {object is WriterMismatchError} */
function isWriterMismatchError(object) { return object instanceof WriterMismatchError; }
/** @param {unknown} object @returns {object is JournalRequiredError} */
function isJournalRequiredError(object) { return object instanceof JournalRequiredError; }
/** @param {unknown} object @returns {object is NotJoinedError} */
function isNotJoinedError(object) { return object instanceof NotJoinedError; }

module.exports = {
    FolderTakenError,
    JournalRequiredError,
    LocalRollbackError,
    NotJoinedError,
    PeerRegressError,
    PublishRegressError,
    StoreIntegrityError,
    StoreRegressError,
    WriterMismatchError,
    isFolderTakenError,
    isJournalRequiredError,
    isLocalRollbackError,
    isNotJoinedError,
    isPeerRegressError,
    isPublishRegressError,
    isSkryniaSyncError,
    isStoreIntegrityError,
    isStoreRegressError,
    isWriterMismatchError,
};
