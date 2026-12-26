using api.Auth;

namespace api.tests.GameProfiles;

public sealed class GameProfileReadRemovalTests
{
    [Fact]
    public void UnpublishedAuthenticatedAccountProfileWrapperIsNotRegisteredAsAController()
    {
        Assert.Null(typeof(AuthController).Assembly.GetType("api.GameProfiles.GameAccountProfileController"));
        Assert.Null(typeof(AuthController).Assembly.GetType("api.GameProfiles.GameAccountProfileService"));
    }
}
