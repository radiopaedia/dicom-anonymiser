import policyFor, { IPolicy } from "./Policies";
import sjcl from "./sjcl.sha512";
import Validator, { IValidatorWarning } from "./Validator";
import { DicomDict, TagDict, TagValue } from "./Message";

// Prefix from Medical Connections
const UIDPREFIX = "1.2.826.0.1.3680043.10.341.";
// We want to keep the hash algorithm the same to preserve references.

/**
 * Thrown when a dataset cannot be fully de-identified. We never return a
 * dataset stamped PatientIdentityRemoved=NO; callers must handle this and
 * withhold the file rather than upload a partially-anonymised dataset.
 */
export class AnonymizationError extends Error {
  readonly warnings: IValidatorWarning[];
  constructor(warnings: IValidatorWarning[]) {
    super(
      "DICOM could not be fully de-identified: " +
        warnings.map((w) => w.text).join("; ")
    );
    this.name = "AnonymizationError";
    this.warnings = warnings;
  }
}

/**
 * A hashed UID will make sure there's no information hidden in the UID
 * but will maintain relationships between dicoms (e.g. same frame of reference)
 */
function hashedUid(oldUid: string, force = false): string {
  var prefix = UIDPREFIX + "512.";
  if (!oldUid.startsWith(prefix) || force) {
    var bits = sjcl.hash.sha512.hash(oldUid);
    return prefix + Math.abs(bits[0]) + "." + Math.abs(bits[1]);
  } else {
    return oldUid;
  }
}

/**
 * This will generate a random UID
 */
function randomUid() {
  var rando = Math.floor(Math.random() * 99999999999999999999);
  return UIDPREFIX + "777." + rando;
}

function applyPolicy(dcm: TagDict, policy: IPolicy) {
  var newDcm: TagDict = {};
  for (const key of Object.keys(dcm)) {
    // Use default action or action specified in policy
    var rule = policy["default"];
    if (key in policy) {
      rule = policy[key];
    }
    var action = rule["action"];
    // For keep actions we can just pass the tag accross...
    if (action == "keep") {
      newDcm[key] = dcm[key];
      // TODO: I'm going to assume we're only regenerating UIDs and they
      // always have a VM (multiplicity) of 1, which may be a bad assumption
    } else if (action == "regenerate") {
      var oldTag = cloneTag(dcm[key]);
      if (rule.method == "random") {
        oldTag["Value"] = [randomUid()];
      } else if (rule.method == "hash") {
        oldTag["Value"] = [hashedUid(`${oldTag["Value"][0]}`)];
      } else if (rule.method == undefined) {
        // do nothing if action is undefined
      } else {
        // exhastiveness
        assertUnreachable(rule["method"]);
      }
      newDcm[key] = oldTag;
      // Then to remove we're just not going to add anything for now.
      // There could be different methods to remove (e.g. just clear the value)
    } else if (action == "remove") {
      // Replacement can be used for tags that require a value..
    } else if (action == "replace" && rule["value"]) {
      oldTag = cloneTag(dcm[key]);
      // We're assuming the policy is correct for VR, etc.
      oldTag["Value"] = rule["value"];
      newDcm[key] = oldTag;
    }
  }

  return newDcm;
}
function assertUnreachable(x: never): never {
  throw new Error("Didn't expect to get here")
}

// Stable implementation UID under the project's root, separate from the
// branches used for instance UIDs.
const IMPLEMENTATION_CLASS_UID = UIDPREFIX + "1.1";

function uidTag(tag: TagValue | undefined, name: string): TagValue {
  const value = tag?.Value[0];
  if (
    !tag ||
    tag.Value.length !== 1 ||
    typeof value !== "string" ||
    value.length > 64 ||
    !/^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*))+$/.test(value)
  ) {
    throw new Error(`Missing or invalid ${name}`);
  }
  return { vr: "UI", Value: [value] };
}

/**
 * Anonymize a DICOM Part 10 file. Write the returned file, which has its own
 * File Meta Information. The input file retains its original header.
 */
export function AnonymizeFile(file: DicomDict): DicomDict {
  // Some files carry the instance UID only in the file meta header. Pass
  // it through the same policy as a dataset UID before using it anywhere.
  const dict = anonymize({
    ...file.dict,
    "00080018": uidTag(
      file.dict["00080018"] ?? file.meta["00020003"],
      "SOP Instance UID"
    ),
  });

  // PS3.15 E.1.1 and PS3.10 Table 7.1-1. The writer supplies a fresh
  // preamble and group length. Only the transfer syntax comes from meta.
  const result = new DicomDict({
    "00020001": { vr: "OB", Value: [new Uint8Array([0, 1]).buffer] },
    "00020002": uidTag(dict["00080016"], "SOP Class UID"),
    "00020003": uidTag(dict["00080018"], "SOP Instance UID"),
    "00020010": uidTag(file.meta["00020010"], "Transfer Syntax UID"),
    "00020012": { vr: "UI", Value: [IMPLEMENTATION_CLASS_UID] },
  });
  result.dict = dict;
  return result;
}

/**
 * Anonymize a dataset only. Use AnonymizeFile when writing a DICOM file
 * so the output does not reuse the source file's identifying metadata.
 */
export default function anonymize(dcm: TagDict): TagDict {
  // Get the policy for this SOP Class
  var sopClassUid = dcm["00080016"]["Value"][0];
  if (typeof sopClassUid !== "string") {
    throw new Error("Invalid dicom; SOP class must be a string.");
  }
  var policy = policyFor(sopClassUid);
  // Apply the anonymization policy.
  var newDcm = applyPolicy(dcm, policy);

  // Check that we don't have any dealbreaker warnings. A level-1 warning means
  // we could not fully de-identify the dataset (e.g. a residual person name or
  // burnt-in annotation). Never emit a file stamped PatientIdentityRemoved=NO:
  // refuse instead, so a partially-anonymised dataset can never be returned.
  var warnings = Validator(newDcm);
  var fatal: IValidatorWarning[] = [];
  for (const key of Object.keys(warnings)) {
    for (const warning of warnings[key]) {
      if (warning.level <= 1) {
        fatal.push(warning);
      }
    }
  }
  if (fatal.length > 0) {
    throw new AnonymizationError(fatal);
  }
  // Add Patient Identity Removed tag (0012,0062)
  newDcm["00120062"] = { vr: "CS", Value: ["YES"] };
  // Add Patient Identity Removal Method tag (0012,0062)
  newDcm["00120063"] = {
    vr: "LO",
    Value: ["Radiopaedia Dicom Anonymizer. github.com/radiopaedia/dicom-anonymiser"],
  };
  // Fix Slice Location if exceeds DS maxlength (16 bytes)
  if (newDcm["00201041"] && warnings["00201041"]?.length > 0) {
    const tagValues = newDcm["00201041"].Value
    for (let id = 0; id < tagValues.length; ++id) {
      // Don't fix scientific notation values
      let value = tagValues[id]
      if (typeof value === "string" && value.match(/eE/) === null) {
        tagValues[id] = value.substr(0,16)
        
        // Make sure we only show the warning if the string was actually changed
        if (value !== tagValues[id]) {
          console.warn(`Warning: clipped Slice Location value from '${value}' to '${tagValues[id]}'.`)
        }
      }
    }
  }

  //var warnings = validate(newDcm);
  return newDcm;
}

function cloneTag(oldTag: TagValue) {
  return {
    Value: [...oldTag.Value],
    vr: "" + oldTag.vr,
  };
}
