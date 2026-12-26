using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace api.Migrations
{
    /// <inheritdoc />
    public partial class AddServerMapDrillInIndexes : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateIndex(
                name: "IX_Rounds_ServerGuid_MapName_StartTime",
                table: "Rounds",
                columns: ["ServerGuid", "MapName", "StartTime"]);

            migrationBuilder.CreateIndex(
                name: "IX_PlayerMapStats_ServerMap_Leaderboard",
                table: "PlayerMapStats",
                columns:
                [
                    "ServerGuid",
                    "MapName",
                    "Year",
                    "Month",
                    "PlayerName",
                    "TotalScore",
                    "TotalKills",
                    "TotalDeaths",
                    "TotalRounds",
                    "TotalPlayTimeMinutes"
                ]);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_Rounds_ServerGuid_MapName_StartTime",
                table: "Rounds");

            migrationBuilder.DropIndex(
                name: "IX_PlayerMapStats_ServerMap_Leaderboard",
                table: "PlayerMapStats");
        }
    }
}
