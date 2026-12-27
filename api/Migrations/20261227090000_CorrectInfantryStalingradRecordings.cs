using api.PlayerTracking;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace api.Migrations;

[DbContext(typeof(PlayerTrackerDbContext))]
[Migration("20261227090000_CorrectInfantryStalingradRecordings")]
public sealed class CorrectInfantryStalingradRecordings : Migration
{
    // Both parts of the reported match lack a join handshake. Their control
    // points and kit template IDs agree with the Infantry round fk9ejdbnvr,
    // whose ServerInfo identifies Infantry even though its level path says bf1942.
    protected override void Up(MigrationBuilder migrationBuilder) =>
        migrationBuilder.Sql(UpdateMod("bf1942", "infantry"));

    protected override void Down(MigrationBuilder migrationBuilder) =>
        migrationBuilder.Sql(UpdateMod("infantry", "bf1942"));

    private static string UpdateMod(string from, string to) => $"""
        UPDATE Recordings SET Mod = '{to}'
        WHERE Game = 'bf1942' AND Level = 'stalingrad' AND Source = 2 AND Mod = '{from}'
          AND ((Slug = 'upadd5etz7' AND lower(ContentHash) = '25f439e22eba5d10b3d7beb513dd0ad6867618a28bcc90c8bb16d195ce9cbf1b')
            OR (Slug = '97qypq6wqd' AND lower(ContentHash) = '142bf716fc0609b54f9608f4503607640222ae323bdc99a5f21e57d5a467ae58'));
        """;
}
