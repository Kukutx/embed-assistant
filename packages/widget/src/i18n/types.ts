/**
 * The interface texts (the chrome: buttons, labels, notices). Answers follow the visitor's language by themselves.
 * Each language is a file in this folder that exports one `Strings` (`satisfies`, so a missing text fails the build).
 */
export interface Strings {
  closeChat: string;
  newChat: string;
  history: string;
  back: string;
  placeholder: string;
  send: string;
  stop: string;
  sources: string;
  /** Label of a source that is an answer checked by the site's team. */
  verified: string;
  copy: string;
  copied: string;
  helpful: string;
  notHelpful: string;
  thanks: string;
  retry: string;
  thinking: string;
  searching: string;
  noConversations: string;
  deleteConversation: string;
  errorGeneric: string;
  errorRateLimited: string;
  errorBusy: string;
  /** Shown in place of personal data the server masked ("[tax id]"). */
  maskedData: string;
  errorBudget: string;
  errorNetwork: string;
  errorUnavailable: string;
  stopped: string;
  untitled: string;
  expand: string;
  collapse: string;
  answerReady: string;
  poweredBy: string;
  talkToHuman: string;
  approvalNeeded: string;
  allow: string;
  deny: string;
  declined: string;
  approved: string;
  related: string;
  handoffFailed: string;
  /** `{name}` is replaced with the person's name. */
  agentJoined: string;
  backToAssistant: string;
  /** The team closed the request for a person (also when nobody had written yet). */
  handoffClosed: string;
  messagePerson: string;
  /** Placeholder when the name is too long to show (often a team or office). */
  messageTeam: string;
  /** Tool chip when the assistant saves or deletes a memory. */
  memoryUpdated: string;
  /** Built-in steps shown while an answer is prepared. */
  stepSearch: string;
  stepHandoff: string;
  stepPlaybook: string;
  memoryTitle: string;
  memoryHint: string;
  memoryEmpty: string;
  forget: string;
  forgetAll: string;
  voiceStart: string;
  voiceStop: string;
  listening: string;
  attachImage: string;
  removeImage: string;
  attachedImage: string;
  imageQuestion: string;
  imageUnsupported: string;
  tooManyImages: string;
  /** "+" button when files can be attached too. */
  removeFile: string;
  fileQuestion: string;
  fileUnsupported: string;
  fileTooLarge: string;
  tooManyFiles: string;
  /** Bottom tabs (help center layout). */
  tabHome: string;
  tabMessages: string;
  tabHelp: string;
  searchHelp: string;
  askQuestion: string;
  continueChat: string;
  /** `{n}` is replaced with the number of articles. */
  articleCount: string;
  oneArticle: string;
  noArticles: string;
  showMore: string;
  openOriginal: string;
  stillNeedHelp: string;
  /** Speaker label of the visitor's messages ("Tu · 11:39"). */
  you: string;
  /** Header menu with new conversation and history. */
  moreActions: string;
  /** Heading of the language choices in the header menu (widgets with texts in more than one language). */
  language: string;
  /** Handoff button after the request. */
  handoffRequested: string;
  /** Header subtitle while waiting for a person. */
  handoffWaiting: string;
  /** `{name}`: the person answering. */
  handoffWith: string;
  /** Start-screen section titles. */
  faqTitle: string;
  servicesTitle: string;
  /** Text feedback: question, thanks, buttons. */
  feedbackQuestion: string;
  feedbackThanks: string;
  yes: string;
  no: string;
  /** Hidden text on links that open in a new tab. */
  newTab: string;
  /** Privacy link in the footer. */
  privacy: string;
  /** Built-in acknowledgement of the privacy notice (same as the protocol's PRIVACY_ACK_TEXTS): `[words]` link the notice. */
  privacyAckText: string;
  /** Its button. */
  privacyAckButton: string;
  /** Said when a question is sent before the acknowledgement. */
  privacyAckRequired: string;
  /** Shown above the notice and said when a search waits for the acknowledgement. */
  privacyAckSearch: string;
  /** Names of scrollable tables and code blocks in answers. */
  tableLabel: string;
  codeLabel: string;
  /** Name of the bottom tab bar. */
  tabsLabel: string;
  /** Button that shows the footer notes on very small screens. */
  notes: string;
  /** Closes an error banner. */
  dismiss: string;
  errorConflict: string;
  /** Before the start-screen links, after an error. */
  errorAlternatives: string;
  /** Attach button: files only, or images and files. */
  attachDocument: string;
  attachAny: string;
  /** `{types}`: "PDF, DOCX, …". */
  attachTypes: string;
  /** `{size}`: "10 MB". */
  attachLimit: string;
  /** Shown instead of the chat when the assistant is for signed-in users only. */
  signInRequired: string;
  /** Button to the site's sign-in page. */
  signIn: string;
  /** Shown instead of the chat while the widget is paused (1.0.45), with the widget's notice and links. */
  paused: string;
  /** Under a question the server did not take because the widget is paused (1.0.46): its text waits in the box. */
  notSent: string;
  /** An answer still being written that the widget cannot follow (e.g. after a reload, on an older server). */
  stillWriting: string;
  /** A question waiting for the answer being written before it. */
  waitingPrevious: string;
  /** A stored file that cannot be downloaded. */
  fileUnavailable: string;
  /** In place of a stored image that cannot be shown. */
  imageUnavailable: string;
  /** Why an upload was refused (with fileUnsupported, fileTooLarge). */
  fileEmpty: string;
  fileUnreadable: string;
  storageFull: string;
  filesUnavailable: string;
  /** Under an answer while its stream is down. */
  reconnecting: string;
  /** `{n}`: the longest text a question can have. */
  textCut: string;
  /** Footer notice when the assistant has none of its own. */
  disclaimerDefault: string;
  /** Under an answer made of passages only (daily budget used up, or no model available). */
  quotesOnly: string;
  /** Read out with the badge on the button: a person wrote while the chat was closed. */
  personUnread: string;
  /** Handed back to the assistant: the team may still pick it up, the visitor can ask again (1.0.47: no wait, no limit). */
  handoffReleased: string;
  /** The paused text while a request for a person waits (servers before 1.0.47: also once handed back): the assistant does not answer, a person still can. */
  handoffReleasedPaused: string;
  /** Handed back while the widget is paused: only what happened (the paused text under it says the rest). */
  handoffLeft: string;
  /** The same for a request closed while the widget is paused (handoffClosed invites questions the widget would refuse). */
  handoffClosedPaused: string;
  /** Under the minutes waited for a person (1.0.47), while the assistant answers. */
  handoffMeanwhile: string;
  /** Above the input while a request for a person waits (1.0.47): `{n}`, the whole minutes waited, by the server's time. */
  handoffWaitingFor: string;
  /** The visitor cancelled their request for a person (1.0.47). */
  handoffCancelled: string;
  /** What stays of an answered card (1.0.47): the visitor asked for a person, or said No. */
  offerYes: string;
  offerNo: string;
  /** The office's contacts offered when nobody joined in time (1.0.47): the contact page, a phone call, an e-mail. */
  contactPage: string;
  contactCall: string;
  contactMail: string;
  /** Short fixed tag next to the assistant's name: it is an AI system. */
  aiTag: string;
  /** What the tag means, read out by screen readers and shown as a tooltip. */
  aiAssistant: string;
}
