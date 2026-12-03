const COUNCILLOR_DATA_FILE = "./councillors.json";
const MP_DATA_FILE = "./mps.json";
const COMBINED_DATA_FILE = "./councillors_and_mps.json";

const COUNCILLOR_IMAGE_DIRECTORY = "./images/councillors";
const MP_IMAGE_DIRECTORY = "./images/mps";
const PARTY_IMAGE_DIRECTORY = "./images/parties";

const PARLIAMENT_API_BASE_URL =
  "https://members-api.parliament.uk/api";

const MP_LOCATION = "Kingston upon Hull";

const MAX_CONCURRENT_DOWNLOADS = 5;
const REQUEST_TIMEOUT_MS = 30_000;

const USER_AGENT =
  "Hull-City-Council-Elected-Representative-Data/1.0";

const ALLOWED_IMAGE_HOSTS = new Set([
  "cmis.hullcc.gov.uk",
  "members-api.parliament.uk",
]);

await Deno.mkdir(COUNCILLOR_IMAGE_DIRECTORY, { recursive: true });
await Deno.mkdir(MP_IMAGE_DIRECTORY, { recursive: true });
await Deno.mkdir(PARTY_IMAGE_DIRECTORY, { recursive: true });

const rawData = await Deno.readTextFile(COUNCILLOR_DATA_FILE);
const councillors = JSON.parse(rawData);

if (!Array.isArray(councillors)) {
  throw new Error(
    `${COUNCILLOR_DATA_FILE} must contain a JSON array.`,
  );
}

/**
 * Produces a safe and stable filename.
 */
function slugify(value) {
  return String(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Normalise party names so Parliament and CMIS party names can match.
 *
 * For example:
 * - Liberal Democrat
 * - Liberal Democrats
 *
 * Both become:
 * - liberal-democrat
 */
function normalisePartyName(value) {
  let partyName = slugify(value ?? "");

  const aliases = {
    "labour-co-operative": "labour",
    "labour-co-op": "labour",
    "labour-and-co-operative": "labour",
    "liberal-democrats": "liberal-democrat",
    "conservatives": "conservative",
    "independent": "independent",
  };

  return aliases[partyName] ?? partyName;
}

/**
 * Validate an image URL against the small set of hosts from which this
 * script is permitted to download images.
 */
function validateRemoteImageUrl(value) {
  if (!value) {
    return null;
  }

  const url = new URL(value);
  const hostname = url.hostname.toLowerCase();

  if (url.protocol !== "https:") {
    throw new Error(`Image URL must use HTTPS: ${value}`);
  }

  if (!ALLOWED_IMAGE_HOSTS.has(hostname)) {
    throw new Error(`Unexpected image host: ${url.hostname}`);
  }

  return url;
}

/**
 * Perform a JSON request with a timeout.
 */
async function fetchJson(url) {
  const requestUrl = url instanceof URL ? url : new URL(url);

  if (requestUrl.protocol !== "https:") {
    throw new Error(
      `API request must use HTTPS: ${requestUrl.toString()}`,
    );
  }

  if (requestUrl.hostname !== "members-api.parliament.uk") {
    throw new Error(
      `Unexpected API host: ${requestUrl.hostname}`,
    );
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS,
  );

  try {
    const response = await fetch(requestUrl, {
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
    });

    if (!response.ok) {
      throw new Error(
        `Request failed with HTTP ${response.status}: ` +
          requestUrl.toString(),
      );
    }

    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Choose a suitable file extension from an image response.
 */
function getExtension(contentType, sourceUrl) {
  const normalisedContentType = contentType
    ?.split(";")[0]
    ?.trim()
    ?.toLowerCase();

  const extensionByContentType = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/svg+xml": ".svg",
  };

  if (extensionByContentType[normalisedContentType]) {
    return extensionByContentType[normalisedContentType];
  }

  const pathname = new URL(sourceUrl).pathname.toLowerCase();
  const pathnameMatch = pathname.match(
    /\.(jpg|jpeg|png|webp|gif|svg)$/,
  );

  if (pathnameMatch) {
    return pathnameMatch[1] === "jpeg"
      ? ".jpg"
      : `.${pathnameMatch[1]}`;
  }

  throw new Error(
    `Could not determine image format for ${sourceUrl}. ` +
      `Received Content-Type: ${contentType ?? "none"}`,
  );
}

/**
 * Download an image to a stable repository-relative path.
 */
async function downloadImage(sourceUrl, directory, basename) {
  const validatedUrl = validateRemoteImageUrl(sourceUrl);

  if (!validatedUrl) {
    return null;
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS,
  );

  try {
    const response = await fetch(validatedUrl, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        Accept:
          "image/avif,image/webp,image/png,image/jpeg," +
          "image/svg+xml,image/*",
        "User-Agent": USER_AGENT,
      },
    });

    if (!response.ok) {
      throw new Error(
        `Image request failed with HTTP ${response.status}: ` +
          sourceUrl,
      );
    }

    const contentType = response.headers.get("content-type");

    if (!contentType?.toLowerCase().startsWith("image/")) {
      throw new Error(
        `Expected an image from ${sourceUrl}, but received ` +
          `${contentType ?? "an unknown content type"}.`,
      );
    }

    const extension = getExtension(contentType, sourceUrl);
    const bytes = new Uint8Array(
      await response.arrayBuffer(),
    );

    const maximumBytes = 5 * 1024 * 1024;

    if (bytes.length === 0) {
      throw new Error(`Empty image returned by ${sourceUrl}`);
    }

    if (bytes.length > maximumBytes) {
      throw new Error(
        `Image exceeds the 5 MB limit: ${sourceUrl}`,
      );
    }

    const filename = `${basename}${extension}`;
    const filesystemPath = `${directory}/${filename}`;

    await removeOtherExtensions(
      directory,
      basename,
      extension,
    );

    await Deno.writeFile(filesystemPath, bytes);

    return filesystemPath.replace(/^\.\//, "");
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Remove an old version if an image's extension changes.
 */
async function removeOtherExtensions(
  directory,
  basename,
  keepExtension,
) {
  const knownExtensions = [
    ".jpg",
    ".jpeg",
    ".png",
    ".webp",
    ".gif",
    ".svg",
  ];

  for (const extension of knownExtensions) {
    if (extension === keepExtension) {
      continue;
    }

    try {
      await Deno.remove(
        `${directory}/${basename}${extension}`,
      );
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }
  }
}

/**
 * Extract a stable CMIS party identifier.
 */
function getPartyId(partyLogoUrl) {
  if (!partyLogoUrl) {
    return null;
  }

  const match = new URL(partyLogoUrl).pathname.match(
    /\/id\/(\d+)(?:\/|$)/i,
  );

  return match?.[1] ?? null;
}

/**
 * Run asynchronous operations in limited-size batches.
 */
async function processInBatches(
  items,
  batchSize,
  callback,
) {
  for (
    let index = 0;
    index < items.length;
    index += batchSize
  ) {
    const batch = items.slice(
      index,
      index + batchSize,
    );

    await Promise.all(batch.map(callback));
  }
}

/**
 * Convert an API date-time to YYYY-MM-DD.
 */
function formatDate(value) {
  if (!value) {
    return null;
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    console.warn(`Could not parse date: ${value}`);
    return null;
  }

  return date.toISOString().slice(0, 10);
}

/**
 * Select an MP email.
 *
 * Prefer the Parliamentary office if several email addresses are
 * returned.
 */
function findEmail(contacts) {
  const withEmail = contacts.filter(
    (contact) => Boolean(contact.email),
  );

  const parliamentaryOffice = withEmail.find(
    (contact) =>
      contact.type?.toLowerCase() ===
      "parliamentary office",
  );

  const preferred = withEmail.find(
    (contact) => contact.isPreferred,
  );

  return (
    parliamentaryOffice?.email ??
    preferred?.email ??
    withEmail[0]?.email ??
    null
  );
}

/**
 * Select an MP telephone number.
 *
 * Prefer the constituency office because it is usually the most
 * useful number for residents. If it is unavailable, use the
 * preferred or Parliamentary office number.
 */
function findTelephone(contacts) {
  const withPhone = contacts.filter(
    (contact) => Boolean(contact.phone),
  );

  const constituencyOffice = withPhone.find(
    (contact) =>
      contact.type?.toLowerCase() ===
      "constituency office",
  );

  const preferred = withPhone.find(
    (contact) => contact.isPreferred,
  );

  const parliamentaryOffice = withPhone.find(
    (contact) =>
      contact.type?.toLowerCase() ===
      "parliamentary office",
  );

  return (
    constituencyOffice?.phone ??
    preferred?.phone ??
    parliamentaryOffice?.phone ??
    withPhone[0]?.phone ??
    null
  );
}

/**
 * Create the public Parliament profile URL.
 */
function getParliamentProfileUrl(memberId) {
  return `https://members.parliament.uk/member/${memberId}/contact`;
}

/*
 * Process councillors and download their images.
 */
const partyDownloads = new Map();

await processInBatches(
  councillors,
  MAX_CONCURRENT_DOWNLOADS,
  async (councillor) => {
    if (!councillor.id) {
      throw new Error(
        `Councillor is missing an id: ${
          JSON.stringify(councillor)
        }`,
      );
    }

    if (councillor.photoUrl) {
      try {
        const localPhotoPath = await downloadImage(
          councillor.photoUrl,
          COUNCILLOR_IMAGE_DIRECTORY,
          String(councillor.id),
        );

        councillor.photoUrl = localPhotoPath;
      } catch (error) {
        console.error(
          `Could not download photo for councillor ` +
            `${councillor.id}:`,
          error,
        );

        councillor.photoUrl = null;
      }
    }

    if (councillor.partyLogoUrl) {
      const partyId = getPartyId(
        councillor.partyLogoUrl,
      );

      const partyName = slugify(
        councillor.party || "unknown-party",
      );

      const partyBasename = partyId
        ? `${partyId}-${partyName}`
        : partyName;

      const partyKey =
        partyId ?? councillor.partyLogoUrl;

      if (!partyDownloads.has(partyKey)) {
        partyDownloads.set(
          partyKey,
          downloadImage(
            councillor.partyLogoUrl,
            PARTY_IMAGE_DIRECTORY,
            partyBasename,
          ).catch((error) => {
            console.error(
              `Could not download logo for ` +
                `${councillor.party}:`,
              error,
            );

            return null;
          }),
        );
      }

      councillor.partyLogoUrl =
        await partyDownloads.get(partyKey);
    }
  },
);

/*
 * Build a lookup of the downloaded councillor party logos.
 *
 * MPs can then reuse the same files without downloading a second logo.
 */
const partyLogoLookup = new Map();

for (const councillor of councillors) {
  if (
    councillor.party &&
    councillor.partyLogoUrl
  ) {
    partyLogoLookup.set(
      normalisePartyName(councillor.party),
      councillor.partyLogoUrl,
    );
  }
}

/*
 * Retrieve current MPs whose constituency contains
 * "Kingston upon Hull".
 *
 * House=1 limits results to the House of Commons.
 */
const memberSearchUrl = new URL(
  `${PARLIAMENT_API_BASE_URL}/Members/Search`,
);

memberSearchUrl.searchParams.set(
  "Location",
  MP_LOCATION,
);

memberSearchUrl.searchParams.set(
  "House",
  "1",
);

memberSearchUrl.searchParams.set(
  "IsCurrentMember",
  "true",
);

memberSearchUrl.searchParams.set(
  "skip",
  "0",
);

memberSearchUrl.searchParams.set(
  "take",
  "20",
);

const searchResult = await fetchJson(
  memberSearchUrl,
);

if (!Array.isArray(searchResult.items)) {
  throw new Error(
    "The Parliament Members API response did not contain " +
      "an items array.",
  );
}

/*
 * Convert each Parliament member into the same basic structure used
 * for councillors.
 */
const mps = [];

await processInBatches(
  searchResult.items,
  MAX_CONCURRENT_DOWNLOADS,
  async (item) => {
    const member = item?.value;

    if (!member?.id) {
      throw new Error(
        `MP search result is missing an id: ${
          JSON.stringify(item)
        }`,
      );
    }

    const membership = member.latestHouseMembership;
    const party = member.latestParty;

    /*
     * Defence in depth: ensure that an unexpected API search result
     * is not published as a current Hull MP.
     */
    if (membership?.house !== 1) {
      console.warn(
        `Skipping member ${member.id} because they are not ` +
          "a Commons member.",
      );

      return;
    }

    if (
      membership.membershipStatus?.statusIsActive !== true
    ) {
      console.warn(
        `Skipping member ${member.id} because their ` +
          "membership is not active.",
      );

      return;
    }

    const constituency =
      membership.membershipFrom ?? null;

    if (
      !constituency
        ?.toLowerCase()
        .includes("kingston upon hull")
    ) {
      console.warn(
        `Skipping member ${member.id} because constituency ` +
          `"${constituency}" does not match Kingston upon Hull.`,
      );

      return;
    }

    const contactUrl =
      `${PARLIAMENT_API_BASE_URL}/Members/` +
      `${member.id}/Contact`;

    let contacts = [];

    try {
      const contactResult = await fetchJson(contactUrl);
      contacts = Array.isArray(contactResult.value)
        ? contactResult.value
        : [];
    } catch (error) {
      /*
       * Contact data is helpful but should not prevent the entire
       * dataset from updating if an individual contact endpoint has
       * a temporary problem.
       */
      console.error(
        `Could not retrieve contact details for MP ` +
          `${member.id}:`,
        error,
      );
    }

    let localPhotoPath = null;

    if (member.thumbnailUrl) {
      try {
        localPhotoPath = await downloadImage(
          member.thumbnailUrl,
          MP_IMAGE_DIRECTORY,
          String(member.id),
        );
      } catch (error) {
        console.error(
          `Could not download photo for MP ` +
            `${member.id}:`,
          error,
        );
      }
    }

    const partyLogoUrl = party?.name
      ? partyLogoLookup.get(
          normalisePartyName(party.name),
        ) ?? null
      : null;

    mps.push({
      id: member.id,
      name: member.nameDisplayAs ?? null,
      title: "MP",

      /*
       * This retains the councillor schema expected by existing
       * consumers. For MPs, ward contains the parliamentary
       * constituency.
       */
      ward: constituency,

      party: party?.name ?? null,
      electedOn: formatDate(
        membership.membershipStartDate,
      ),
      profileUrl: getParliamentProfileUrl(
        member.id,
      ),
      photoUrl: localPhotoPath,
      partyLogoUrl,
      email: findEmail(contacts),
      telephone: findTelephone(contacts),
    });
  },
);

/*
 * Promise-based batches can complete in a different order. Sort the
 * output so that generated files and Git commits remain stable.
 */
councillors.sort((first, second) =>
  String(first.name ?? "").localeCompare(
    String(second.name ?? ""),
    "en-GB",
  )
);

mps.sort((first, second) =>
  String(first.name ?? "").localeCompare(
    String(second.name ?? ""),
    "en-GB",
  )
);

const combinedRepresentatives = [
  ...councillors,
  ...mps,
];

await Deno.writeTextFile(
  COUNCILLOR_DATA_FILE,
  `${JSON.stringify(councillors, null, 2)}\n`,
);

await Deno.writeTextFile(
  MP_DATA_FILE,
  `${JSON.stringify(mps, null, 2)}\n`,
);

await Deno.writeTextFile(
  COMBINED_DATA_FILE,
  `${JSON.stringify(
    combinedRepresentatives,
    null,
    2,
  )}\n`,
);

console.log(
  `Processed ${councillors.length} councillors, ` +
    `${mps.length} MPs and ` +
    `${partyDownloads.size} party logos.`,
);