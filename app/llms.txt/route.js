import llms from "../llms-lib";
export const dynamic = "force-static";
export function GET() {
  return new Response(llms.llmsTxt(), { headers: { "content-type": llms.TEXT_PLAIN } });
}
