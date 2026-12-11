import { NotifiableError } from "./notifiableError";

/**
 * Base class for certificate-related errors.
 * Use `instanceof CertificateError` to check if an error is a certificate error.
 */
export abstract class CertificateError extends NotifiableError {}
