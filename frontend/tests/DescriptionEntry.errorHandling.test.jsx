/**
 * @jest-environment jsdom
 */

import {
    makePhotoRetrievalError,
    makeEntrySubmissionError,
    makePhotoStorageError,
    getUserFriendlyErrorMessage,
    isPhotoRetrievalError,
    isEntrySubmissionError
} from '../src/DescriptionEntry/errors.js';

describe('Error Handling System', () => {
    describe('Error Classes', () => {
        it('creates PhotoRetrievalError with correct properties', () => {
            const error = makePhotoRetrievalError(
                'Photo data corrupted',
                'test-request-id'
            );
            
            expect(error.message).toBe('Photo data corrupted');
            expect(error.requestIdentifier).toBe('test-request-id');
            expect(error.isRecoverable).toBe(true);
            expect(error.name).toBe('PhotoRetrievalError');
            expect(isPhotoRetrievalError(error)).toBe(true);
        });

        it('creates EntrySubmissionError with correct properties', () => {
            const error = makeEntrySubmissionError(
                'Server error',
                500
            );
            
            expect(error.message).toBe('Server error');
            expect(error.statusCode).toBe(500);
            expect(error.isRecoverable).toBe(true);
            expect(error.name).toBe('EntrySubmissionError');
            expect(isEntrySubmissionError(error)).toBe(true);
        });
    });

    describe('Error Message Generation', () => {
        it('generates appropriate message for photo retrieval errors', () => {
            const error = makePhotoRetrievalError('JSON parse failed');
            const message = getUserFriendlyErrorMessage(error);
            expect(message).toContain('corrupted');
        });

        it('generates appropriate message for network errors', () => {
            const error = makeEntrySubmissionError('fetch failed');
            const message = getUserFriendlyErrorMessage(error);
            expect(message).toContain('Network');
        });

        it('handles uppercase fetch/file hints for photo retrieval errors', () => {
            const error = makePhotoRetrievalError('File conversion failed after FETCH');
            const message = getUserFriendlyErrorMessage(error);
            expect(message).toContain('Failed to process');
        });

        it('returns access denied message for photo storage permission errors', () => {
            const error = makePhotoStorageError('Permission denied while writing image');
            const message = getUserFriendlyErrorMessage(error);
            expect(message).toContain('browser settings');
        });

        it('generates appropriate message for validation errors', () => {
            const error = makeEntrySubmissionError('Invalid input', 400);
            const message = getUserFriendlyErrorMessage(error);
            expect(message).toContain('Invalid data');
        });

        it('shows the engine\'s own words when a browser\'s full storage refused the entry', () => {
            const words = "This browser's storage is full, so this could not be saved.";
            const error = makeEntrySubmissionError(words, 507);
            expect(getUserFriendlyErrorMessage(error)).toBe(words);
        });

        it('shows the engine\'s own words when the entry needs vau.place, which cannot be reached', () => {
            const words = "This needs vau.place, which cannot be reached now.";
            const error = makeEntrySubmissionError(words, 503);
            expect(getUserFriendlyErrorMessage(error)).toBe(words);
        });

        it('handles unknown errors gracefully', () => {
            const error = new Error('Unknown error');
            const message = getUserFriendlyErrorMessage(error);
            expect(message).toBe('Unknown error');
        });
    });

    describe('Type Guards', () => {
        it('correctly identifies PhotoRetrievalError', () => {
            const error = makePhotoRetrievalError('test');
            expect(isPhotoRetrievalError(error)).toBe(true);
            expect(isEntrySubmissionError(error)).toBe(false);
        });

        it('correctly identifies EntrySubmissionError', () => {
            const error = makeEntrySubmissionError('test');
            expect(isEntrySubmissionError(error)).toBe(true);
            expect(isPhotoRetrievalError(error)).toBe(false);
        });

        it('returns false for regular errors', () => {
            const error = new Error('regular error');
            expect(isPhotoRetrievalError(error)).toBe(false);
            expect(isEntrySubmissionError(error)).toBe(false);
        });

        it('returns false for non-error values', () => {
            expect(isPhotoRetrievalError('string')).toBe(false);
            expect(isEntrySubmissionError(null)).toBe(false);
            expect(isPhotoRetrievalError(undefined)).toBe(false);
        });
    });
});
