package name.modid.mixin;

import name.modid.arena.LandArena;
import net.minecraft.network.protocol.game.ServerboundMovePlayerPacket;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.network.ServerGamePacketListenerImpl;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * 陆地训练场按移动包判定（《陆地判定按移动包设计方案》J1）：服务端每处理完一个移动包，把这时玩家的位置交给 {@link LandArena#onMove}。
 *
 * <p>挂在 {@code handleMovePlayer} 的 RETURN（1025 行起）：接受（{@code absSnapTo}）、拉回（{@code teleport}）、过早返回都在这里结束，
 * 这时 {@code player.position()} 就是服务端认定的位置。网络线程上的那次调用在 {@code ensureRunningOnSameThread} 抛异常转到主线程，
 * 到不了 RETURN，所以这里只在主线程执行。
 */
@Mixin(ServerGamePacketListenerImpl.class)
public abstract class ServerMoveJudgeMixin {

    @Shadow
    public ServerPlayer player;

    @Inject(method = "handleMovePlayer", at = @At("RETURN"))
    private void stevex$judgeMove(ServerboundMovePlayerPacket packet, CallbackInfo ci) {
        LandArena.onMove(this.player);
    }
}
