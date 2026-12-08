/**
 * Where known cloud endpoints process data: data only, read by models/region.ts. A family names its hosts and either
 * a fixed region or where the region's name is (a host label, the host before a suffix, the path), with the names in
 * an EU member state and those outside it; a name in neither list is `unknown`. Adding a provider or a region is an
 * entry here, with a test.
 */
import type { Region } from "@embed-assistant/protocol";

export interface EndpointFamily {
  family: string;
  /** Exact host names. */
  hosts?: string[];
  /** Host suffixes (`.amazonaws.com`): the host ends with one of them. */
  suffixes?: string[];
  /** With `suffixes`: the host also has a label starting with this (a service among others on the same domain). */
  labelPrefix?: string;
  /** The answer for every host of the family. */
  region?: Region;
  /** Where the region's name is: a host label matching this pattern, the host before its suffix, or a path pattern's first group. */
  name?: { label: string } | { beforeSuffix: true } | { anyListedLabel: true } | { path: string };
  eu?: string[];
  nonEu?: string[];
  /** Names outside Europe by their form (`us-east-1`), so a new one there needs no entry. */
  nonEuPattern?: string;
  /**
   * The model id may route a call elsewhere (an inference profile such as `eu.` or `global.`): group 1 of `pattern` is the
   * profile; a profile listed in `eu` keeps the address's answer when that is `eu` (else `unknown`), any other is `non_eu`.
   */
  modelProfile?: { pattern: string; eu: string[] };
}

export const ENDPOINT_FAMILIES: EndpointFamily[] = [
  { family: "OpenAI", hosts: ["api.openai.com"], region: "non_eu" },
  { family: "OpenAI (EU data residency)", hosts: ["eu.api.openai.com"], region: "eu" },
  { family: "Anthropic", hosts: ["api.anthropic.com"], region: "non_eu" },
  {
    // bedrock-runtime.<region>.amazonaws.com (and -fips, VPC endpoints); other AWS services may forward anywhere.
    family: "AWS Bedrock",
    suffixes: [".amazonaws.com", ".api.aws"],
    labelPrefix: "bedrock",
    name: { label: "^[a-z]{2}(?:-[a-z]+)+-\\d+$" },
    // London (eu-west-2) and Zurich (eu-central-2) are outside the EU.
    eu: ["eu-central-1", "eu-west-1", "eu-west-3", "eu-north-1", "eu-south-1", "eu-south-2"],
    nonEu: ["eu-west-2", "eu-central-2"],
    nonEuPattern: "^(?:us|us-gov|ca|sa|mx|ap|me|af|il|cn)-[a-z]+-\\d+$",
    modelProfile: { pattern: "^([a-z]{2,6}(?:-[a-z]+)?)\\.[a-z0-9-]+\\.", eu: ["eu"] },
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
    // Serverless models and machine-learning endpoints name their region. An Azure OpenAI or AI Foundry resource address
    // (<name>.openai.azure.com) does not, and a Global deployment behind it may process anywhere: not read.
    family: "Azure",
    suffixes: [".models.ai.azure.com", ".inference.ml.azure.com"],
    name: { anyListedLabel: true },
    eu: ["westeurope", "northeurope", "francecentral", "francesouth", "germanywestcentral", "germanynorth", "swedencentral", "swedensouth", "italynorth", "polandcentral", "spaincentral", "austriaeast", "belgiumcentral", "denmarkeast"],
    nonEu: [
      "uksouth", "ukwest", "switzerlandnorth", "switzerlandwest", "norwayeast", "norwaywest", "eastus", "eastus2", "westus", "westus2", "westus3", "centralus",
      "northcentralus", "southcentralus", "westcentralus", "canadacentral", "canadaeast", "brazilsouth", "brazilsoutheast", "australiaeast", "australiasoutheast",
      "australiacentral", "japaneast", "japanwest", "koreacentral", "koreasouth", "centralindia", "southindia", "westindia", "eastasia", "southeastasia", "uaenorth",
      "uaecentral", "southafricanorth", "southafricawest", "qatarcentral", "israelcentral", "mexicocentral", "newzealandnorth",
    ],
  },
];
