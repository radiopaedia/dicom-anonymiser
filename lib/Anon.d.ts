import { IValidatorWarning } from "./Validator";
import { DicomDict, TagDict } from "./Message";
/**
 * Thrown when a dataset cannot be fully de-identified. We never return a
 * dataset stamped PatientIdentityRemoved=NO; callers must handle this and
 * withhold the file rather than upload a partially-anonymised dataset.
 */
export declare class AnonymizationError extends Error {
    readonly warnings: IValidatorWarning[];
    constructor(warnings: IValidatorWarning[]);
}
/**
 * Anonymize a DICOM Part 10 file. Write the returned file, which has its own
 * File Meta Information. The input file retains its original header.
 */
export declare function AnonymizeFile(file: DicomDict): DicomDict;
/**
 * Anonymize a dataset only. Use AnonymizeFile when writing a DICOM file
 * so the output does not reuse the source file's identifying metadata.
 */
export default function anonymize(dcm: TagDict): TagDict;
