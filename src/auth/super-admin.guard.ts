import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export async function requireActiveSuperAdmin(
  prisma: PrismaService,
  actorId: string | undefined,
) {
  if (actorId && actorId !== 'admin') {
    const user = await prisma.adminUser.findUnique({
      where: { id: actorId },
      select: { type: true, isActive: true },
    });
    if (user?.isActive && user.type === 'super-admin') return;
  }
  throw new ForbiddenException('Acesso exclusivo a Super Admin ativo');
}

@Injectable()
export class SuperAdminGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext) {
    const { admin } = context
      .switchToHttp()
      .getRequest<{ admin: { sub: string } }>();
    await requireActiveSuperAdmin(this.prisma, admin.sub);
    return true;
  }
}
