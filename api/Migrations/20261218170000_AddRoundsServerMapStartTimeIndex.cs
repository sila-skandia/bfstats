using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace api.Migrations
{
    /// <summary>
    /// Index for GET /stats/rounds?serverGuid=…&amp;mapName=… (data-explorer drill-in).
    ///
    /// Seq Slow 17:00Z 12-18: HTTP 200 in 38.9s (TraceId 86d1927b19c0d3f567105a131f4457fe).
    /// COUNT(*) WHERE ServerGuid = @g AND MapName = @m was 38,868ms; the StartTime DESC
    /// LIMIT 5 page then finished in 1ms. No hourly overlap. Collection #1210 had
    /// already finished. MapName equality (no instr) is live.
    ///
    /// Closed PR #71 indexed (ServerGuid, MapName, StartTime) for a page hop that was
    /// 22s on a different server and never landed. Do not reopen it. Closed PR #46
    /// indexed (ServerGuid, MapName) for COUNT and also never landed. This index's
    /// left prefix serves COUNT; StartTime serves ORDER BY LIMIT.
    ///
    /// First start after migrate builds the index before the API serves traffic.
    /// </summary>
    public partial class AddRoundsServerMapStartTimeIndex : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateIndex(
                name: "IX_Rounds_ServerGuid_MapName_StartTime",
                table: "Rounds",
                columns: new[] { "ServerGuid", "MapName", "StartTime" });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_Rounds_ServerGuid_MapName_StartTime",
                table: "Rounds");
        }
    }
}
