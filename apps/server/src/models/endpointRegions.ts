/**
 * Where known cloud endpoints process data: data only, read by models/region.ts. A family names its hosts and either
 * a fixed region or where the region's name is (a group of a host pattern, the host or its last label before a suffix,
 * the path), with the names in an EU member state and those outside it; a name in neither list is `unknown`. Adding a
 * provider or a region is an entry here, with a test.
 */
import type { Region } from "@m-ai-a/protocol";

export interface EndpointFamily {
  family: string;
  /** Exact host names. */
  hosts?: string[];
  /** Host suffixes (`.models.ai.azure.com`): the host ends with one of them. */
  suffixes?: string[];
  /** The whole host matches this pattern (one service among others on the same domain); group 1 is the region's name. */
  hostPattern?: string;
  /** The answer for every host of the family. */
  region?: Region;
  /** Where the region's name is: the host before its suffix, the last label before it, or a path pattern's first group. */
  name?: { beforeSuffix: true } | { labelBeforeSuffix: true } | { path: string };
  eu?: string[];
  nonEu?: string[];
  /** Names outside Europe by their form (`us-east-1`), so a new one there needs no entry. */
  nonEuPattern?: string;
  /**
   * The model id may route a call elsewhere (an inference profile such as `eu.` or `global.`): group 1 of `pattern` is the
   * profile; a profile listed in `eu` keeps the address's answer when that is `eu` (else `unknown`), any other is `non_eu`.
   * A model id matching `unsaid` routes where its id does not say: `unknown`, or `non_eu` from an address outside the EU.
   */
  modelProfile?: { pattern: string; eu: string[]; unsaid?: string };
}

export const ENDPOINT_FAMILIES: EndpointFamily[] = [
  { family: "OpenAI", hosts: ["api.openai.com"], region: "non_eu" },
  // Its data residency region is Europe (the EEA and Switzerland), so it may process outside the EU: the admin confirms.
  { family: "OpenAI (Europe data residency)", hosts: ["eu.api.openai.com"], region: "unknown" },
  { family: "Anthropic", hosts: ["api.anthropic.com"], region: "non_eu" },
  {
    // bedrock-runtime(-fips) and bedrock-mantle in a region, directly or through a VPC endpoint. Other hosts, even named
    // bedrock (an agent runtime, a load balancer, a bucket), may forward anywhere.
    family: "AWS Bedrock",
    hostPattern: "^(?:vpce-[a-z0-9-]+\\.)?bedrock-(?:runtime(?:-fips)?|mantle)\\.([a-z]{2,4}(?:-[a-z]+)+-\\d+)\\.(?:amazonaws\\.com|vpce\\.amazonaws\\.com|api\\.aws)$",
    // London (eu-west-2) and Zurich (eu-central-2) are outside the EU.
    eu: ["eu-central-1", "eu-west-1", "eu-west-3", "eu-north-1", "eu-south-1", "eu-south-2"],
    nonEu: ["eu-west-2", "eu-central-2"],
    nonEuPattern: "^(?:us|us-gov|ca|sa|mx|ap|me|af|il|cn)-[a-z]+-\\d+$",
    // An application inference profile or a prompt router (its ARN) may wrap or route to a global or US profile.
    modelProfile: { pattern: "^([a-z]{2,6}(?:-[a-z]+)?)\\.[a-z0-9-]+\\.", eu: ["eu"], unsaid: "(?:application-inference-profile|prompt-router|default-prompt-router)/" },
  },
  {
    family: "Google Vertex AI",
    suffixes: ["-aiplatform.googleapis.com"],
    name: { beforeSuffix: true },
    // London (europe-west2) and Zurich (europe-west6) are outside the EU.
    eu: ["europe-central2", "europe-north1", "europe-north2", "europe-southwest1", "europe-west1", "europe-west3", "europe-west4", "europe-west8", "europe-west9", "europe-west10", "europe-west12"],
    nonEu: ["europe-west2", "europe-west6"],
    nonEuPattern: "^(?:us|northamerica|southamerica|asia|australia|me|africa)-[a-z]+\\d+$",
  },
  // The global endpoint: `locations/global` may process anywhere; another location on it is not read.
  { family: "Google Vertex AI (global endpoint)", hosts: ["aiplatform.googleapis.com"], name: { path: "/locations/([a-z0-9-]+)(?:/|$)" }, nonEu: ["global"] },
  {
    // Serverless models and machine-learning endpoints name their region just before the suffix (<endpoint>.<region>.…;
    // the endpoint's name is its owner's choice). An Azure OpenAI or AI Foundry resource address (<name>.openai.azure.com)
    // does not, and a Global deployment behind it may process anywhere: not read.
    family: "Azure",
    suffixes: [".models.ai.azure.com", ".inference.ml.azure.com"],
    name: { labelBeforeSuffix: true },
    eu: ["westeurope", "northeurope", "francecentral", "francesouth", "germanywestcentral", "germanynorth", "swedencentral", "swedensouth", "italynorth", "polandcentral", "spaincentral", "austriaeast", "belgiumcentral", "denmarkeast"],
    nonEu: [
      "uksouth", "ukwest", "switzerlandnorth", "switzerlandwest", "norwayeast", "norwaywest", "eastus", "eastus2", "westus", "westus2", "westus3", "centralus",
      "northcentralus", "southcentralus", "westcentralus", "canadacentral", "canadaeast", "brazilsouth", "brazilsoutheast", "australiaeast", "australiasoutheast",
      "australiacentral", "japaneast", "japanwest", "koreacentral", "koreasouth", "centralindia", "southindia", "westindia", "eastasia", "southeastasia", "uaenorth",
      "uaecentral", "southafricanorth", "southafricawest", "qatarcentral", "israelcentral", "mexicocentral", "newzealandnorth",
    ],
  },
];
